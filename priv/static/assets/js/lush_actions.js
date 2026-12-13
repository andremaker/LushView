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
    typeof node?.getAttribute === "function" && node.getAttribute("lush-click") !== null,
  )
  const control = fromPath || event.target?.closest?.("[lush-click]")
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

function reconciliationMode(target) {
  return target?.getAttribute?.("lush-reconcile-mode") || null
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
      const heldKeys = new Set()
      const blockedHeldKeys = new Map()
      const controlAvailability = new Map()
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
        if (!clockSyncStarted) syncClock()

        const clientNowMs = performance.now()
        const result = actorAdapter.receiveSnapshot(snapshot, {
          clientNowMs,
          serverMinusClientMs: estimatedServerMinusClientMs,
          ...(actorSnapThreshold === undefined ? {} : {threshold: actorSnapThreshold}),
        })

        if (result.ignoredCourseSnapshot) {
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
        const state = actorAdapter.getState(actor, now)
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
          values: result.state.values,
          change_rates: result.state.changeRates,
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

      function vectorFractions(actor, vectorName, keys = heldKeys, blocked = new Set()) {
        const members = actorAdapter.getVectors(actor)?.[vectorName]
        if (!members) return null
        const fractions = Object.fromEntries(members.map(member => [member, 0]))
        const directionByKey = {
          ArrowLeft: [0, -1], a: [0, -1], A: [0, -1],
          ArrowRight: [0, 1], d: [0, 1], D: [0, 1],
          ArrowUp: [1, -1], w: [1, -1], W: [1, -1],
          ArrowDown: [1, 1], s: [1, 1], S: [1, 1],
        }
        for (const key of keys) {
          if (blocked.has(key)) continue
          const direction = directionByKey[key]
          if (!direction) continue
          const axis = direction[0]
          if (members[axis]) fractions[members[axis]] += direction[1]
        }
        return fractions
      }

      function sendKeyboardState({resume = false, waitForFreshPress = false, onlyActor = null} = {}) {
        for (const {actor, control} of controlEntries()) {
          if (onlyActor && actor !== onlyActor) continue
          const availabilityKey = `${actor}:${keyboardControlName}`
          if (control.enabled === false) continue
          let blocked = blockedHeldKeys.get(availabilityKey) || new Set()
          if (waitForFreshPress) {
            blocked = new Set(heldKeys)
            blockedHeldKeys.set(availabilityKey, blocked)
          } else if (resume) {
            blockedHeldKeys.delete(availabilityKey)
            blocked = new Set()
          }
          for (const input of control.inputs) {
            if (input.actor !== actor || input.kind !== "vector") continue
            const fractions = vectorFractions(actor, input.name, heldKeys, blocked)
            if (!fractions) continue
            reportControlInput(actor, keyboardControlName, {
              kind: "vector", name: input.name, fractions,
            })
          }
        }
      }

      function updateKeyboardAvailability() {
        if (!keyboardControlName) return
        for (const {actor, control} of controlEntries()) {
          const key = `${actor}:${keyboardControlName}`
          const enabled = control.enabled !== false
          const wasEnabled = controlAvailability.get(key)
          controlAvailability.set(key, enabled)
          if (enabled && wasEnabled === false) {
            sendKeyboardState({
              resume: control.resume_held_keys !== false,
              waitForFreshPress: control.resume_held_keys === false,
              onlyActor: actor,
            })
          }
        }
      }

      function keyboardEventKey(event) {
        return ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "a", "A", "d", "D", "w", "W", "s", "S"]
          .includes(event.key)
      }

      function onKeyDown(event) {
        if (!keyboardControlName || !keyboardEventKey(event)) return
        if (event.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || "")) return
        if (heldKeys.has(event.key)) return
        heldKeys.add(event.key)
        sendKeyboardState()
      }

      function onKeyUp(event) {
        if (!keyboardControlName || !keyboardEventKey(event)) return
        heldKeys.delete(event.key)
        for (const blocked of blockedHeldKeys.values()) blocked.delete(event.key)
        sendKeyboardState()
      }

      function onWindowBlur() {
        heldKeys.clear()
        for (const blocked of blockedHeldKeys.values()) blocked.clear()
        sendKeyboardState()
      }

      function syncClock() {
        if (destroyed || typeof hook.pushEvent !== "function" ||
            (!actorSnapshotSeen && !root.querySelector?.('[lush-reconcile-mode="client-responsive"]') && !hasActionCourses())) return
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
        root.removeEventListener("lush:action:handoff", onHandoff)
        keyboardTarget.removeEventListener?.("keydown", onKeyDown)
        keyboardTarget.removeEventListener?.("keyup", onKeyUp)
        globalThis.window?.removeEventListener?.("blur", onWindowBlur)
        if (rootCleanups.get(root) === cleanup) rootCleanups.delete(root)
        for (const [id, request] of pending) {
          clearTimeout(request.timer)
          if (request.previewed) resolveLinearActionPreview(request.target, id, false)
        }
        pending.clear()
        lastActorReports.clear()
        heldKeys.clear()
        blockedHeldKeys.clear()
        controlAvailability.clear()
      }

      function getPositionTiming() {
        return {position_age_ms: estimatedOneWayMs}
      }

      function onClick(event) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        const control = actionControl(event, root)
        if (!control) return
        const action = control.getAttribute("lush-click")
        if (action !== "linear" && action !== "stop") return

        const target = targetFor(root, control.getAttribute("lush-target"))
        const velocity = action === "linear" ? parseVelocity(control) : [0, 0]
        if (!target || !velocity) return

        const positionTimestampMs = performance.now()
        const position = logicalPosition(target, positionTimestampMs)
        const reconciliationWindowMs = reconciliationWindow(target)
        const reconciliationModeValue = reconciliationMode(target)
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
          if (reconciliationModeValue) payload.reconciliation_mode = reconciliationModeValue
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
      discoverActionCourses()
      syncClock()
      root.addEventListener("lush:action:handoff", onHandoff)
      actorSnapshotRef = hook.handleEvent?.("lush:actor_snapshot", receiveActorSnapshot) || null
      if (keyboardControlName) {
        keyboardTarget.addEventListener?.("keydown", onKeyDown)
        keyboardTarget.addEventListener?.("keyup", onKeyUp)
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
