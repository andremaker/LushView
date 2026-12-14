import {parseActionCourse} from "./lush_movement.js"
import {
  estimateServerClockOffset,
  logicalBounds,
  logicalPosition,
  registerActionCourse,
  setServerClockOffset,
} from "./lush_renderer.js"
import {createActorAdapter} from "./lush_actor_runtime.js"
import {createActorRenderer} from "./lush_actor_renderer.js"
import {
  installLushPublicInterface,
  publishActorState,
  registerControlHandlers,
  removeActorView,
} from "./lush_public_interface.js"

if (globalThis.window) installLushPublicInterface(globalThis.window)

const ACTION_EVENT = "lush:action"
const PREVIEW_TIMEOUT_MS = 10_000
let nextRequestId = 1
const rootCleanups = new WeakMap()
const ACTION_COURSE_ATTRIBUTE = "data-lush-action-course"

function actionCourseAttributes(element) {
  return (element?.getAttribute?.("lush-extrapolate") || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
}

function actionControl(event, root) {
  const path = event.composedPath?.() || []
  const fromPath = path.find(node =>
    typeof node?.getAttribute === "function" && (node.getAttribute("lush-click") !== null || node.getAttribute("lush-click") !== null),
  )
  const control = fromPath || event.target?.closest?.("[lush-click]") || event.target?.closest?.("[lush-click]")
  if (!control || !root.contains(control)) return null

  const ownerView = element => element.closest?.("[data-phx-session], [data-phx-main]") || null
  if (ownerView(control) !== ownerView(root)) return null
  if (control.matches?.(":disabled") || control.closest?.("[disabled], [aria-disabled='true'], [inert]")) return null
  return control
}

function parseVelocity(control) {
  const value = control.getAttribute("lush-velocity")
  if (!value) return null
  const parts = value.trim().split(/[\s,]+/)
  if (parts.length !== 2 || parts.some(part => part === "")) return null
  const velocity = parts.map(Number)
  return velocity.every(Number.isFinite) ? velocity : null
}

function reconciliationWindow(target) {
  const value = target?.getAttribute?.("lush-reconcile-snap-window-ms")
  if (value === null || value === undefined || value === "") return null
  const windowMs = Number(value)
  return Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : null
}

function reconciliationPolicy(target) {
  return target?.getAttribute?.("lush-reconcile-policy") || null
}

function targetFor(root, id) {
  if (!id) return null
  if (root.id === id) return root
  return [...root.querySelectorAll("[id]")].find(element => element.id === id) || null
}

function requestId() {
  return `lush-${Date.now()}-${nextRequestId++}`
}

function emitMovementTelemetry(element, phase, event, payload) {
  element?.dispatchEvent?.(new CustomEvent("lush:movement-telemetry", {
    bubbles: true,
    detail: {phase, event, payload},
  }))
}

export function createLushActionsHook({
  previewLinearAction,
  resolveLinearActionPreview,
  actorAdapter: providedActorAdapter,
  onActorState,
  actorSnapThreshold,
  actorReportIntervalMs = 0,
}) {
  return {
    mounted() {
      this._lushActions?.cleanup()
      const hook = this
      const root = this.el
      const originalPushEvent = hook.pushEvent
      const publicWindow = globalThis.window
      if (publicWindow) installLushPublicInterface(publicWindow)
      if (!Number.isFinite(actorReportIntervalMs) || actorReportIntervalMs < 0) {
        throw new TypeError("actorReportIntervalMs must be a nonnegative finite number")
      }
      const actorAdapter = typeof providedActorAdapter === "function"
        ? providedActorAdapter(root)
        : providedActorAdapter || createActorAdapter({onState: onActorState})
      const actorRenderer = createActorRenderer({
        root,
        getActorState: (actor, nowMs) => actorAdapter.getState(actor, nowMs),
      })
      const controller = globalThis.document?.createElement?.("span") || null
      if (controller) {
        controller.id = `${root.id || "lush-view"}-controller`
        controller.hidden = true
        controller.setAttribute("aria-hidden", "true")
        root.insertAdjacentElement("afterend", controller)
      }

      if (controller) hook.pushEvent = (event, payload, onReply) => {
        const view = hook.__view()
        const pending = view.pushHookEvent(controller, null, event, payload || {})
        if (onReply) pending.then(({reply, ref}) => onReply(reply, ref), () => {})
        return pending.then(({reply}) => reply)
      }
      rootCleanups.get(root)?.()
      const clockScope = {}
      root.__lushClockScope = clockScope
      const pending = new Map()
      let destroyed = false
      let clockSyncGeneration = 0
      let clockSyncStarted = false
      let clockSyncTimer = null
      let estimatedOneWayMs = 0
      let estimatedServerMinusClientMs = null
      let actorSnapshotSeen = false
      let actorSnapshotRef = null
      const lastActorReports = new Map()
      const courses = new Map()
      const heldKeys = new Map()
      const heldMouseButtons = new Set()
      const blockedHeldKeys = new Map()
      const controlAvailability = new Map()
      const keyboardBindings = new Map()
      const pointerBaselines = new Map()
      const controlInputIndices = new Map()
      const pointerServerIndices = new Map()
      let unregisterControlHandlers = null
      const keyboardControlName = root.getAttribute?.("data-lush-control")
      const keyboardTarget = globalThis.document?.addEventListener ? globalThis.document : root

      function actionCourseElements() {
        const elements = [...(root.querySelectorAll?.(`[${ACTION_COURSE_ATTRIBUTE}]`) || [])]
        if (root.getAttribute?.(ACTION_COURSE_ATTRIBUTE) !== null) elements.unshift(root)
        return elements
      }

      function hasActionCourses() {
        return actionCourseElements().some(element => element.getAttribute(ACTION_COURSE_ATTRIBUTE))
      }

      function discoverActionCourses() {
        const elements = actionCourseElements()
        const liveElements = new Set(elements)
        for (const element of courses.keys()) {
          if (!liveElements.has(element) || element.isConnected === false) {
            registerActionCourse(element, null)
            courses.delete(element)
          }
        }

        for (const element of elements) {
          const raw = element.getAttribute(ACTION_COURSE_ATTRIBUTE)
          if (!raw) {
            if (courses.has(element)) registerActionCourse(element, null)
            courses.delete(element)
            continue
          }
          const parsed = parseActionCourse(raw, actionCourseAttributes(element))
          if (!parsed) {
            if (courses.has(element)) registerActionCourse(element, null)
            courses.delete(element)
            continue
          }
          const timestampRaw = element.getAttribute?.("data-lush-timestamp") ?? root.getAttribute?.("data-lush-timestamp")
          const timestamp = timestampRaw === null ? parsed.startedAt : Number(timestampRaw)
          const fallbackOffset = Number.isFinite(timestamp) ? timestamp - performance.now() : parsed.startedAt - performance.now()
          registerActionCourse(element, parsed, fallbackOffset)
          courses.set(element, parsed)
        }
      }

      function finish(id, accepted) {
        const request = pending.get(id)
        if (!request) return
        if (accepted && request.previewed) return
        clearTimeout(request.timer)
        pending.delete(id)
        if (!accepted && request.previewed) resolveLinearActionPreview(request.target, id, false)
      }

      function onHandoff(event) {
        const id = event.detail?.id
        const request = pending.get(id)
        if (!request) return
        clearTimeout(request.timer)
        pending.delete(id)
      }

      function receiveActorSnapshot(snapshot) {
        if (destroyed) return
        actorSnapshotSeen = true
        const snapshotControls = Object.entries(snapshot.controls || {})
        const staleControlSnapshot = snapshotControls.some(([name, control]) =>
          Number.isInteger(control?.input_index) &&
          control.input_index < (controlInputIndices.get(name) ?? 0))

        for (const [name, control] of snapshotControls) {
          if (Number.isInteger(control?.input_index)) {
            controlInputIndices.set(name, Math.max(controlInputIndices.get(name) ?? 0, control.input_index))
          }
        }

        if (staleControlSnapshot) {
          actorRenderer.render(snapshot.actor, performance.now())
          updateKeyboardAvailability()
          return
        }

        if (!clockSyncStarted) syncClock()

        const clientNowMs = performance.now()
        const result = actorAdapter.receiveSnapshot(snapshot, {
          clientNowMs,
          serverMinusClientMs: estimatedServerMinusClientMs,
          ...(actorSnapThreshold === undefined ? {} : {threshold: actorSnapThreshold}),
        })

        if (result.ignoredCourseSnapshot) {
          if (publicWindow) publishActorState(publicWindow, root, snapshot.actor,
            nowMs => actorAdapter.getState(snapshot.actor, nowMs), {
              config: {
                changeRateBases: snapshot.change_rate_bases,
                boundaries: snapshot.boundaries,
                vectors: snapshot.vectors,
                reconciliation: snapshot.reconciliation,
                course: snapshot.course,
              },
              server: {sample: result.serverSample, sameCourse: true},
              controls: {
                definitions: snapshot.controls,
                inputs: snapshot.control_inputs,
              },
            })
          actorRenderer.render(snapshot.actor, clientNowMs)
          updateKeyboardAvailability()
          return
        }

        if (result.accepted && providedActorAdapter && typeof onActorState === "function") {
          onActorState(snapshot.actor, result.state, result)
        }
        if (result.accepted && publicWindow) {
          publishActorState(publicWindow, root, snapshot.actor,
            nowMs => actorAdapter.getState(snapshot.actor, nowMs), {
              config: {
                changeRateBases: snapshot.change_rate_bases,
                boundaries: snapshot.boundaries,
                vectors: snapshot.vectors,
                reconciliation: snapshot.reconciliation,
                course: snapshot.course,
              },
              server: {
                sample: result.serverSample,
                projectedValues: result.projectedServerValues,
                vectorActions: result.vectorActions,
              },
              controls: {
                definitions: snapshot.controls,
                inputs: snapshot.control_inputs,
              },
            })
        }
        if (result.accepted) actorRenderer.render(snapshot.actor, performance.now())
        updateKeyboardAvailability()
      }

      function reportActorSample(actor) {
        if (destroyed || typeof hook.pushEvent !== "function") return false
        const now = performance.now()
        const state = actorAdapter.reportSample?.(actor, now) || actorAdapter.getState(actor, now)
        if (!state) return false
        const previousReport = lastActorReports.get(actor)
        if (previousReport !== undefined && now - previousReport < actorReportIntervalMs) return false

        const payload = {
          actor,
          sampled_at_ms: now,
          values: state.values,
          change_rates: state.changeRates,
        }
        if (estimatedServerMinusClientMs !== null) {
          payload.position_server_timestamp_ms = now + estimatedServerMinusClientMs
        } else {
          payload.position_age_ms = estimatedOneWayMs
        }

        try {
          hook.pushEvent("lush:actor_sample", payload)
          lastActorReports.set(actor, now)
          return true
        } catch (_error) {
          return false
        }
      }

      function reportControlInput(actor, control, input) {
        if (destroyed || typeof hook.pushEvent !== "function") return false
        const now = performance.now()
        const result = actorAdapter.applyControlInput(actor, control, input, now)
        if (!result?.accepted) return false
        const reportState = actorAdapter.reportSample?.(actor, now) || result.state
        if (publicWindow) {
          publishActorState(publicWindow, root, actor,
            nowMs => actorAdapter.getState(actor, nowMs), {
              lastInput: {control, input, sampledAtMs: now},
            })
        }
        actorRenderer.render(actor, now)
        const payload = {
          actor,
          sampled_at_ms: now,
          values: reportState.values,
          change_rates: reportState.changeRates,
          control,
          input,
        }
        if (estimatedServerMinusClientMs !== null) {
          payload.position_server_timestamp_ms = now + estimatedServerMinusClientMs
        } else {
          payload.position_age_ms = estimatedOneWayMs
        }
        try {
          hook.pushEvent("lush:actor_sample", payload, reply => {
            if (destroyed || reply?.accepted !== false || !reply.sample) return
            receiveActorSnapshot({actor, ...reply.sample})
          })
          return true
        } catch (_error) {
          return false
        }
      }

      function controlEntries() {
        if (!keyboardControlName) return []
        const entries = []
        for (const actor of actorAdapter.listActors()) {
          const control = actorAdapter.getControls(actor)?.[keyboardControlName]
          if (control?.type === "keyboard") entries.push({actor, control})
        }
        return entries
      }

      function buttonSetBindings(control) {
        const set = Object.hasOwn(control, "button_set") ? control.button_set : "arrows"
        if (set === null) return []
        const presets = {
          arrows: [
            {identity: "key:ArrowLeft", dimensionIndex: 0, amount: -1},
            {identity: "key:ArrowRight", dimensionIndex: 0, amount: 1},
            {identity: "key:ArrowUp", dimensionIndex: 1, amount: -1},
            {identity: "key:ArrowDown", dimensionIndex: 1, amount: 1},
          ],
          wasd: [
            {identity: "key:a", dimensionIndex: 0, amount: -1}, {identity: "key:A", dimensionIndex: 0, amount: -1},
            {identity: "key:d", dimensionIndex: 0, amount: 1}, {identity: "key:D", dimensionIndex: 0, amount: 1},
            {identity: "key:w", dimensionIndex: 1, amount: -1}, {identity: "key:W", dimensionIndex: 1, amount: -1},
            {identity: "key:s", dimensionIndex: 1, amount: 1}, {identity: "key:S", dimensionIndex: 1, amount: 1},
          ],
        }
        if (set === "arrows") return presets.arrows
        if (set === "wasd") return presets.wasd
        if (!Array.isArray(set)) return []
        return set.flatMap(binding => {
          if (!binding || typeof binding !== "object" || Array.isArray(binding)) return []
          if (!Number.isFinite(binding.amount) || binding.amount < -1 || binding.amount > 1) return []
          let identity
          if (typeof binding.key === "string" && binding.key.length > 0) {
            identity = `key:${binding.key}`
          } else if (binding.key && typeof binding.key === "object" &&
                     !Array.isArray(binding.key) &&
                     ["left", "middle", "right"].includes(binding.key.mouse_button)) {
            identity = `mouse_button:${binding.key.mouse_button}`
          } else {
            return []
          }
          if (binding.dimension !== undefined && (typeof binding.dimension !== "string" || binding.dimension.length === 0)) return []
          return [{identity, dimension: binding.dimension, amount: binding.amount}]
        })
      }

      function keyboardIdentities(event) {
        return [...new Set([event.key, event.code]
          .filter(value => typeof value === "string" && value.length > 0)
          .map(value => `key:${value}`))]
      }

      function keyboardPhysicalKey(event) {
        if (typeof event.code === "string" && event.code.length > 0) return `code:${event.code}`
        if (typeof event.key === "string" && event.key.length > 0) return `key:${event.key}`
        return null
      }

      function activeButtonIdentities(keys = heldKeys, buttons = heldMouseButtons) {
        const identities = []
        for (const event of keys.values()) identities.push(...keyboardIdentities(event))
        return new Set([
          ...identities,
          ...[...buttons].map(button => `mouse_button:${button}`),
        ])
      }

      function vectorFractions(actor, vectorName, control, active = activeButtonIdentities(), blocked = new Set()) {
        const members = actorAdapter.getVectors(actor)?.[vectorName]
        if (!members) return null
        const fractions = Object.fromEntries(members.map(member => [member, 0]))
        const bindings = buttonSetBindings(control)
        for (const identity of active) {
          if (blocked.has(identity)) continue
          for (const binding of bindings) {
            if (binding.identity !== identity) continue
            const member = binding.dimension ?? members[binding.dimensionIndex]
            if (Object.hasOwn(fractions, member)) fractions[member] += binding.amount
          }
        }
        return fractions
      }

      function scalarRate(actor, attribute, control, active = activeButtonIdentities(), blocked = new Set()) {
        const base = actorAdapter.getChangeRateBases(actor)?.[attribute]
        if (!Number.isFinite(base)) return null
        let fraction = 0
        for (const identity of active) {
          if (blocked.has(identity)) continue
          for (const binding of buttonSetBindings(control)) {
            if (binding.identity === identity && binding.dimension === undefined && binding.dimensionIndex === undefined) {
              fraction += binding.amount
            }
          }
        }
        return fraction * base
      }

      function sendKeyboardState({resume = false, waitForFreshPress = false, onlyActor = null} = {}) {
        for (const {actor, control} of controlEntries()) {
          if (onlyActor && actor !== onlyActor) continue
          const availabilityKey = `${actor}:${keyboardControlName}`
          if (control.enabled === false) continue
          let blocked = blockedHeldKeys.get(availabilityKey) || new Set()
          if (waitForFreshPress) {
            blocked = new Set([
              ...[...heldKeys.values()].flatMap(keyboardIdentities),
              ...[...heldMouseButtons].map(button => `mouse_button:${button}`),
            ])
            blockedHeldKeys.set(availabilityKey, blocked)
          } else if (resume) {
            blockedHeldKeys.delete(availabilityKey)
            blocked = new Set()
          }
          for (const input of control.inputs) {
            if (input.actor !== actor) continue
            if (input.kind === "vector") {
              const fractions = vectorFractions(actor, input.name, control, activeButtonIdentities(), blocked)
              if (!fractions) continue
              reportControlInput(actor, keyboardControlName, {kind: "vector", name: input.name, fractions})
            } else if (input.kind === "attribute") {
              const change_rate = scalarRate(actor, input.name, control, activeButtonIdentities(), blocked)
              if (change_rate === null) continue
              reportControlInput(actor, keyboardControlName, {kind: "attribute", name: input.name, change_rate})
            }
          }
        }
      }

      function updateKeyboardAvailability() {
        if (!keyboardControlName) return
        for (const {actor, control} of controlEntries()) {
          const key = `${actor}:${keyboardControlName}`
          const enabled = control.enabled !== false
          const wasEnabled = controlAvailability.get(key)
          const bindings = JSON.stringify(buttonSetBindings(control))
          const previousBindings = keyboardBindings.get(key)
          controlAvailability.set(key, enabled)
          keyboardBindings.set(key, bindings)
          if (enabled && wasEnabled === false) {
            sendKeyboardState({
              resume: control.resume_held_keys !== false,
              waitForFreshPress: control.resume_held_keys === false,
              onlyActor: actor,
            })
          } else if (enabled && previousBindings !== undefined && previousBindings !== bindings) {
            sendKeyboardState({onlyActor: actor})
          }
        }
      }

      function keyboardEventKey(event) {
        const physicalKey = keyboardPhysicalKey(event)
        const identities = keyboardIdentities(event)
        return (physicalKey !== null && heldKeys.has(physicalKey)) || controlEntries().some(({control}) =>
          buttonSetBindings(control).some(binding => identities.includes(binding.identity)))
      }

      function onKeyDown(event) {
        if (!keyboardControlName || !keyboardEventKey(event)) return
        if (event.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || "")) return
        const physicalKey = keyboardPhysicalKey(event)
        if (physicalKey === null || heldKeys.has(physicalKey)) return
        heldKeys.set(physicalKey, {key: event.key, code: event.code})
        sendKeyboardState()
      }

      function onKeyUp(event) {
        if (!keyboardControlName || !keyboardEventKey(event)) return
        const physicalKey = keyboardPhysicalKey(event)
        const held = physicalKey === null ? null : heldKeys.get(physicalKey)
        heldKeys.delete(physicalKey)
        const releasedIdentities = new Set([...keyboardIdentities(event), ...(held ? keyboardIdentities(held) : [])])
        for (const blocked of blockedHeldKeys.values()) {
          for (const identity of releasedIdentities) blocked.delete(identity)
        }
        sendKeyboardState()
      }

      function canonicalMouseButton(button) {
        if (button === 0 || button === "0") return "left"
        if (button === 1 || button === "1") return "middle"
        if (button === 2 || button === "2") return "right"
        return null
      }

      function mouseButtonIsBound(button) {
        const identity = `mouse_button:${button}`
        return controlEntries().some(({control}) => buttonSetBindings(control).some(binding => binding.identity === identity))
      }

      function onMouseDown(event) {
        if (!keyboardControlName) return
        const button = canonicalMouseButton(event.button)
        if (!button || !mouseButtonIsBound(button) || heldMouseButtons.has(button)) return
        heldMouseButtons.add(button)
        sendKeyboardState()
      }

      function onMouseUp(event) {
        if (!keyboardControlName) return
        const button = canonicalMouseButton(event.button)
        if (!button || (!heldMouseButtons.has(button) && !mouseButtonIsBound(button))) return
        heldMouseButtons.delete(button)
        for (const blocked of blockedHeldKeys.values()) blocked.delete(`mouse_button:${button}`)
        sendKeyboardState()
      }

      function onWindowBlur() {
        heldKeys.clear()
        heldMouseButtons.clear()
        for (const blocked of blockedHeldKeys.values()) blocked.clear()
        sendKeyboardState()
      }

      function controlConfig(name, type) {
        for (const actor of actorAdapter.listActors()) {
          const control = actorAdapter.getControls(actor)?.[name]
          if (control && control.enabled !== false && (!type || control.type === type)) return {actor, control}
        }
        return null
      }

      function nextControlIndex(name, control) {
        const serverIndex = Number.isInteger(control.input_index) ? control.input_index : 0
        const current = Math.max(controlInputIndices.get(name) ?? 0, serverIndex)
        const next = current + 1
        controlInputIndices.set(name, next)
        return next
      }

      function reconcileControlReply(name, index, reply) {
        if (!reply || reply.control !== undefined && reply.control !== name) return
        const latest = controlInputIndices.get(name) ?? 0
        if (Number.isInteger(reply.input_index)) {
          pointerServerIndices.set(name, Math.max(pointerServerIndices.get(name) ?? 0, reply.input_index))
          if (reply.input_index > latest) controlInputIndices.set(name, reply.input_index)
        }
        if (reply.actor && reply.sample && (reply.accepted === false || reply.input_index >= index)) {
          receiveActorSnapshot({actor: reply.actor, ...reply.sample})
        }
      }

      function pushControlEvent(eventName, payload, name, index) {
        try {
          hook.pushEvent(eventName, payload, reply => reconcileControlReply(name, index, reply))
          return true
        } catch (_error) {
          return false
        }
      }

      function triggerControl(name) {
        const selected = controlConfig(name, "trigger")
        if (!selected) return false
        const {control} = selected
        const courses = Array.isArray(control.courses) ? control.courses : []
        if (courses.length === 0 || typeof control.course_id_prefix !== "string" || control.course_id_prefix.length === 0) return false
        const inputIndex = nextControlIndex(name, control)
        const selectedCourse = courses[(inputIndex - 1) % courses.length]
        const actor = selectedCourse?.actor
        const definition = selectedCourse?.definition
        if (typeof actor !== "string" || !definition || typeof definition !== "object") return false
        const now = performance.now()
        const startedAt = estimatedServerMinusClientMs === null ? now : now + estimatedServerMinusClientMs
        const state = actorAdapter.getState(actor, now)
        if (!state) return false
        const precedingCourse = actorAdapter.getCourseCheckpoint?.(actor, now)
        const course = {
          ...definition,
          id: `${control.course_id_prefix}-${inputIndex}`,
          origin: state.values,
          started_at: startedAt,
        }
        const result = actorAdapter.startCourse(actor, course, {
          nowMs: now,
          startedAtMs: startedAt,
          serverMinusClientMs: estimatedServerMinusClientMs,
        })
        if (!result.accepted) return false
        actorRenderer.render(actor, now)
        if (publicWindow) publishActorState(publicWindow, root, actor, time => actorAdapter.getState(actor, time), {
          lastInput: {control: name, inputIndex, sampledAtMs: now},
        })
        pushControlEvent("lush:control_trigger", {
          control: name,
          input_index: inputIndex,
          ...(precedingCourse ? {preceding_course: precedingCourse} : {}),
        }, name, inputIndex)
        return true
      }

      function localScenePoint(scene, event) {
        const rect = scene.getBoundingClientRect?.()
        if (!rect || rect.width <= 0 || rect.height <= 0) return null
        const viewBox = scene.viewBox?.baseVal
        const scaleX = viewBox?.width > 0 ? viewBox.width / rect.width : 1
        const scaleY = viewBox?.height > 0 ? viewBox.height / rect.height : 1
        const originX = viewBox?.x ?? 0
        const originY = viewBox?.y ?? 0
        const x = (event.clientX - rect.left) * scaleX + originX
        const y = (event.clientY - rect.top) * scaleY + originY
        return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
      }

      function targetCourse(actor, input, point, control, index, now) {
        const members = actorAdapter.getVectors(actor)?.[input.name]
        if (!members || members.length !== 2) return false
        const bounds = actorAdapter.getBoundaries(actor) || {}
        const values = actorAdapter.getState(actor, now)?.values
        if (!values) return false
        const targets = point.map((value, i) => {
          const member = members[i]
          const pair = bounds[member]
          return pair ? Math.max(pair[0], Math.min(pair[1], value)) : value
        })
        const deltas = members.map((attribute, i) => targets[i] - values[attribute])
        const distance = Math.sqrt(deltas.reduce((sum, delta) => sum + delta * delta, 0))
        if (distance === 0) return true
        const actions = members.flatMap((attribute, i) => {
          if (deltas[i] === 0) return []
          return [{
            attribute,
            factors: {target: targets[i], base_rate: Math.abs(deltas[i]) / distance},
            options: {},
          }]
        })
        const startedAt = estimatedServerMinusClientMs === null ? now : now + estimatedServerMinusClientMs
        const definition = {
          id: `${control.course_id_prefix}-${index}`,
          origin: values,
          started_at: startedAt,
          repeat: false,
          steps: [{actions, completion: "all"}],
        }
        return actorAdapter.startCourse(actor, definition, {
          nowMs: now,
          startedAtMs: startedAt,
          serverMinusClientMs: estimatedServerMinusClientMs,
        }).accepted
      }

      function pointerControl(name, movement) {
        const selected = controlConfig(name, "mousemove")
        if (!selected || !movement || typeof movement !== "object") return false
        const {control} = selected
        if (control.mode !== "target" && control.mode !== "displacement") return false
        if (control.mode === "target" && (!control.course_id_prefix || typeof control.course_id_prefix !== "string")) return false
        const values = control.mode === "target" ? movement.point : movement.delta
        if (!Array.isArray(values) || values.length !== 2 || !values.every(Number.isFinite)) return false
        const index = nextControlIndex(name, control)
        const now = performance.now()
        let payloadValue
        for (const input of control.inputs || []) {
          if (input.kind !== "vector") continue
          if (control.mode === "target" && Array.isArray(movement.point) && movement.point.length === 2) {
            if (!targetCourse(input.actor, input, movement.point, control, index, now)) continue
            payloadValue = {point: movement.point}
          } else if (control.mode === "displacement" && Array.isArray(movement.delta) && movement.delta.length === 2) {
            const members = actorAdapter.getVectors(input.actor)?.[input.name]
            if (!members || members.length !== 2) continue
            const delta = Object.fromEntries(members.map((member, i) => [member, movement.delta[i]]))
            if (!actorAdapter.applyDisplacement(input.actor, delta, now).accepted) continue
            payloadValue = {delta: movement.delta}
          }
          if (payloadValue) {
            actorRenderer.render(input.actor, now)
            if (publicWindow) publishActorState(publicWindow, root, input.actor, time => actorAdapter.getState(input.actor, time), {
              lastInput: {control: name, inputIndex: index, sampledAtMs: now},
            })
          }
        }
        if (!payloadValue) return false
        pushControlEvent("lush:control_pointer", {control: name, input_index: index, ...payloadValue}, name, index)
        return true
      }

      function pointerElements() {
        const elements = [...(root.querySelectorAll?.("[lush-mousemove]") || [])]
        if (root.getAttribute?.("lush-mousemove") !== null) elements.unshift(root)
        return elements
      }

      function pointerElementFor(event) {
        const path = event.composedPath?.() || []
        return path.find(node => typeof node?.getAttribute === "function" && node.getAttribute("lush-mousemove") !== null && root.contains(node)) ||
          event.target?.closest?.("[lush-mousemove]") || null
      }

      function onPointerMove(event) {
        const scene = pointerElementFor(event)
        if (!scene || !root.contains(scene)) return
        const name = scene.getAttribute("lush-mousemove")
        const selected = controlConfig(name, "mousemove")
        if (!selected) return
        const point = localScenePoint(scene, event)
        if (!point) return
        const key = `${name}:${event.pointerId ?? 0}`
        if (selected.control.mode === "displacement") {
          const previous = pointerBaselines.get(key)
          pointerBaselines.set(key, point)
          if (!previous) return
          const delta = [point[0] - previous[0], point[1] - previous[1]]
          pointerControl(name, {delta})
        } else {
          pointerControl(name, {point})
        }
      }

      function resetPointerBaseline(event) {
        const scene = pointerElementFor(event)
        if (!scene) return
        const name = scene.getAttribute("lush-mousemove")
        const key = `${name}:${event.pointerId ?? 0}`
        pointerBaselines.delete(key)
      }

      function syncClock() {
        if (destroyed || typeof hook.pushEvent !== "function" ||
            (!actorSnapshotSeen && !root.querySelector?.('[lush-reconcile-policy="client-responsive"]') && !hasActionCourses())) return
        clockSyncStarted = true
        clearTimeout(clockSyncTimer)
        const generation = ++clockSyncGeneration
        const startedAt = performance.now()
        const measurements = []

        function measure() {
          if (destroyed || generation !== clockSyncGeneration) return
          const sentAt = performance.now()
          try {
            hook.pushEvent("lush:clock_ping", {}, reply => {
              const receivedAt = performance.now()
              if (destroyed || generation !== clockSyncGeneration || !Number.isFinite(reply?.server_time_ms)) return
              const offset = estimateServerClockOffset(sentAt, receivedAt, reply.server_time_ms)
              if (offset === null) return
              measurements.push({offset, rtt: receivedAt - sentAt, receivedAt})
              while (measurements.length && receivedAt - measurements[0].receivedAt > 300_000) {
                measurements.shift()
              }
              if (measurements.length >= 2) {
                const best = measurements.reduce((a, b) => a.rtt <= b.rtt ? a : b)
                estimatedServerMinusClientMs = best.offset
                setServerClockOffset(best.offset, clockScope)
                actorAdapter.setServerClockOffset?.(best.offset, receivedAt)
                actorRenderer.refresh(receivedAt)
                estimatedOneWayMs = best.rtt / 2
              }
            })
          } catch (_error) {
            // A later measurement or reconnect can recover.
          }
          const interval = performance.now() - startedAt < 5_000 ? 500 : 30_000
          clockSyncTimer = setTimeout(measure, interval)
        }

        measure()
      }

      function cleanup() {
        if (destroyed) return
        destroyed = true
        clockSyncGeneration++
        clearTimeout(clockSyncTimer)
        if (actorSnapshotRef) hook.removeHandleEvent?.(actorSnapshotRef)
        actorSnapshotRef = null
        actorRenderer.destroy()
        if (publicWindow) removeActorView(publicWindow, root)
        for (const element of courses.keys()) registerActionCourse(element, null)
        courses.clear()
        setServerClockOffset(null, clockScope)
        if (root.__lushPositionTiming === getPositionTiming) delete root.__lushPositionTiming
        if (root.__lushClockScope === clockScope) delete root.__lushClockScope
        hook.pushEvent = originalPushEvent
        controller?.remove()
        root.removeEventListener("click", onClick)
        root.removeEventListener("pointermove", onPointerMove)
        root.removeEventListener("pointerleave", resetPointerBaseline, true)
        root.removeEventListener("pointercancel", resetPointerBaseline)
        unregisterControlHandlers?.()
        unregisterControlHandlers = null
        root.removeEventListener("lush:action:handoff", onHandoff)
        keyboardTarget.removeEventListener?.("keydown", onKeyDown)
        keyboardTarget.removeEventListener?.("keyup", onKeyUp)
        keyboardTarget.removeEventListener?.("mousedown", onMouseDown)
        keyboardTarget.removeEventListener?.("mouseup", onMouseUp)
        globalThis.window?.removeEventListener?.("blur", onWindowBlur)
        if (rootCleanups.get(root) === cleanup) rootCleanups.delete(root)
        for (const [id, request] of pending) {
          clearTimeout(request.timer)
          if (request.previewed) resolveLinearActionPreview(request.target, id, false)
        }
        pending.clear()
        lastActorReports.clear()
        heldKeys.clear()
        heldMouseButtons.clear()
        blockedHeldKeys.clear()
        controlAvailability.clear()
        keyboardBindings.clear()
      }

      function getPositionTiming() {
        return {position_age_ms: estimatedOneWayMs}
      }

      function onClick(event) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        const control = actionControl(event, root)
        if (!control) return
        const triggerName = control.getAttribute("lush-click")
        if (triggerName) {
          const outcome = triggerControl(triggerName)
          if (outcome) {
            event.preventDefault()
            event.stopPropagation?.()
          }
          return
        }
        const action = control.getAttribute("lush-click")
        if (action !== "linear" && action !== "stop") return

        const target = targetFor(root, control.getAttribute("lush-target"))
        const velocity = action === "linear" ? parseVelocity(control) : [0, 0]
        if (!target || !velocity) return

        const positionTimestampMs = performance.now()
        const position = logicalPosition(target, positionTimestampMs)
        const reconciliationWindowMs = reconciliationWindow(target)
        const reconciliationPolicyValue = reconciliationPolicy(target)
        const id = requestId()
        event.preventDefault()
        for (const [priorId, request] of pending) {
          if (request.target === target) {
            clearTimeout(request.timer)
            pending.delete(priorId)
          }
        }
        const previewed = previewLinearAction(target, id, velocity, positionTimestampMs)
        const timer = setTimeout(() => {
          pending.delete(id)
          if (previewed) resolveLinearActionPreview(target, id, false)
        }, PREVIEW_TIMEOUT_MS)
        pending.set(id, {target, timer, previewed})

        try {
          const payload = {id, action, target: target.id}
          const bounds = logicalBounds(target)
          if (bounds) payload.bounds = bounds
          if (action === "linear") payload.velocity = velocity
          if (position) {
            payload.position = position
            payload.position_timestamp_ms = positionTimestampMs
            Object.assign(payload, getPositionTiming())
          }
          if (reconciliationWindowMs !== null) payload.reconciliation_window_ms = reconciliationWindowMs
          if (reconciliationPolicyValue) payload.reconciliation_policy = reconciliationPolicyValue
          emitMovementTelemetry(target, "sent", ACTION_EVENT, payload)
          hook.pushEvent(ACTION_EVENT, payload, reply => {
            emitMovementTelemetry(target, "received", ACTION_EVENT, reply)
            if (destroyed || !reply || reply.id !== id) return
            finish(id, reply.accepted === true)
          })
        } catch (_error) {
          finish(id, false)
        }
      }

      this._lushActions = {
        cleanup,
        syncClock,
        discoverActionCourses,
        needsClockSync: () => !clockSyncStarted,
        actorAdapter,
        actorRenderer,
        reportActorSample,
        reportControlInput,
      }
      root.__lushPositionTiming = getPositionTiming
      rootCleanups.set(root, cleanup)
      root.addEventListener("click", onClick)
      root.addEventListener("pointermove", onPointerMove)
      root.addEventListener("pointerleave", resetPointerBaseline, true)
      root.addEventListener("pointercancel", resetPointerBaseline)
      discoverActionCourses()
      syncClock()
      root.addEventListener("lush:action:handoff", onHandoff)
      actorSnapshotRef = hook.handleEvent?.("lush:actor_snapshot", receiveActorSnapshot) || null
      if (publicWindow) {
        unregisterControlHandlers = registerControlHandlers(publicWindow, root, {
          supports(method, name) {
            const type = method === "trigger" ? "trigger" : method === "pointer" ? "mousemove" : null
            return Boolean(controlConfig(name, type))
          },
          trigger: triggerControl,
          input: (name, actor, input) => reportControlInput(actor, name, input),
          pointer: pointerControl,
        })
      }
      if (keyboardControlName) {
        keyboardTarget.addEventListener?.("keydown", onKeyDown)
        keyboardTarget.addEventListener?.("keyup", onKeyUp)
        keyboardTarget.addEventListener?.("mousedown", onMouseDown)
        keyboardTarget.addEventListener?.("mouseup", onMouseUp)
        globalThis.window?.addEventListener?.("blur", onWindowBlur)
        updateKeyboardAvailability()
      }
    },

    updated() {
      this._lushActions?.discoverActionCourses()
      this._lushActions?.actorRenderer.refresh()
      if (this._lushActions?.needsClockSync()) this._lushActions.syncClock()
    },

    reconnected() {
      this._lushActions?.syncClock()
    },

    destroyed() {
      this._lushActions?.cleanup()
      this._lushActions = null
    },
  }
}
