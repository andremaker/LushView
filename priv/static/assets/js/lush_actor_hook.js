import {createActorAdapter} from "./lush_actor_runtime.js"
import {createActorRenderer} from "./lush_actor_renderer.js"
import {
  installLushPublicInterface,
  publishActorState,
  registerControlHandlers,
  removeActorView,
  removeActorState,
} from "./lush_public_interface.js"

if (globalThis.window) installLushPublicInterface(globalThis.window)

const rootCleanups = new WeakMap()

function estimateServerClockOffset(sentAt, receivedAt, serverTime) {
  if (![sentAt, receivedAt, serverTime].every(Number.isFinite) || receivedAt < sentAt) return null
  return serverTime - (sentAt + receivedAt) / 2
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

export function createLushActorHook({
  actorAdapter: providedActorAdapter,
  onActorState,
  beforeUpdate,
  onUpdate,
  onBindingUpdate,
  actorSnapThreshold,
  actorReportIntervalMs = 0,
  beforeLogicalInput,
  mapPhysicalInput,
  beforeClientCorrection,
  afterClientCorrection,
} = {}) {
  if (beforeLogicalInput !== undefined && typeof beforeLogicalInput !== "function") {
    throw new TypeError("beforeLogicalInput must be a function")
  }
  if (mapPhysicalInput !== undefined && typeof mapPhysicalInput !== "function") {
    throw new TypeError("mapPhysicalInput must be a function")
  }
  if (beforeClientCorrection !== undefined && typeof beforeClientCorrection !== "function") {
    throw new TypeError("beforeClientCorrection must be a function")
  }
  if (afterClientCorrection !== undefined && typeof afterClientCorrection !== "function") {
    throw new TypeError("afterClientCorrection must be a function")
  }
  return {
    mounted() {
      this._lushActor?.cleanup()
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
        getActorSerial: actor => actorAdapter.getSerial?.(actor) ?? null,
        beforeUpdate,
        onUpdate,
        onBindingUpdate,
        onFrame: refreshActiveLogicalInputs,
        shouldRunFrame: hasActiveLogicalInputs,
      })
      const controller = globalThis.document?.createElement?.("span") || null
      if (controller) {
        controller.id = `${root.id || "lush-view"}-controller`
        controller.hidden = true
        controller.setAttribute("aria-hidden", "true")
        root.insertAdjacentElement("afterend", controller)
      }

      let runtimeEpoch = 0
      let activeServerSession = null
      let runtimeInitialized = false
      let runtimeActivity = false
      const pushEvent = (event, payload, onReply) => {
        if (event !== "lush:clock_ping") runtimeActivity = true
        const epoch = runtimeEpoch
        const guardedReply = onReply && ((...args) => {
          if (epoch === runtimeEpoch) onReply(...args)
        })
        if (controller) {
          const view = hook.__view()
          const pending = view.pushHookEvent(controller, null, event, payload || {})
          if (guardedReply) pending.then(({reply, ref}) => guardedReply(reply, ref), () => {})
          return pending.then(({reply}) => reply)
        }
        return originalPushEvent.call(hook, event, payload, guardedReply)
      }
      rootCleanups.get(root)?.()
      let destroyed = false
      let clockSyncGeneration = 0
      let clockSyncStarted = false
      let clockSyncTimer = null
      let estimatedOneWayMs = 0
      let estimatedServerMinusClientMs = null
      let actorInitializedRef = null
      let actorSnapshotRef = null
      let actorRemovedRef = null
      let actorControlsRef = null
      let actorTickIntervalMs = 100
      let pointerFlushTimer = null
      const lastActorReports = new Map()
      const lastReportedLogicalInputs = new Map()
      const pendingLogicalInputReports = new Map()
      const heldKeys = new Map()
      const heldMouseButtons = new Set()
      const activeLogicalInputs = new Map()
      const logicalInputKeysByActor = new Map()
      const blockedHeldKeys = new Map()
      const controlAvailability = new Map()
      const keyboardBindings = new Map()
      const keyboardStateByActor = new Map()
      const pointerBaselines = new Map()
      const pendingPointerControls = new Map()
      const pendingPhysicalActorReports = new Set()
      const controlInputIndices = new Map()
      const pointerServerIndices = new Map()
      let unregisterControlHandlers = null
      const keyboardControlNames = (root.getAttribute?.("data-lush-control") || "").trim().split(/\s+/).filter(Boolean)
      const keyboardControlNameSet = new Set(keyboardControlNames)
      const keyboardControlName = keyboardControlNames.length > 0
      const keyboardTarget = globalThis.document?.addEventListener ? globalThis.document : root

      function belongsToView(event) {
        if (event?.view_id == null) return true
        const viewId = hook.__view?.()?.id ?? root.closest?.("[data-phx-session], [data-phx-main]")?.id ?? root.id
        return event.view_id === viewId
      }

      function rememberLogicalInputKey(actor, key) {
        let keys = logicalInputKeysByActor.get(actor)
        if (!keys) logicalInputKeysByActor.set(actor, keys = new Set())
        keys.add(key)
      }

      function forgetKeyboardState(actor, name) {
        const key = JSON.stringify([actor, name])
        controlAvailability.delete(key)
        keyboardBindings.delete(key)
        blockedHeldKeys.delete(key)
        const names = keyboardStateByActor.get(actor)
        names?.delete(name)
        if (names?.size === 0) keyboardStateByActor.delete(actor)
      }

      function receiveRuntimeInitialized(event) {
        if (destroyed || !belongsToView(event)) return
        if (typeof event?.session !== "string" || !/^[0-9a-f]{24}$/.test(event.session) ||
            activeServerSession === event.session) return
        activeServerSession = event.session
        const actors = actorAdapter.listActors()
        const firstInitialization = !runtimeInitialized && !runtimeActivity && actors.length === 0
        runtimeInitialized = true
        if (!firstInitialization) runtimeEpoch++
        for (const actor of actors) {
          if (publicWindow) removeActorState(publicWindow, root, actor)
          if (!actorAdapter.reset) actorAdapter.removeActor?.(actor)
        }
        if (actorAdapter.reset) actorAdapter.reset(event.session)
        lastActorReports.clear()
        lastReportedLogicalInputs.clear()
        pendingLogicalInputReports.clear()
        activeLogicalInputs.clear()
        logicalInputKeysByActor.clear()
        blockedHeldKeys.clear()
        controlAvailability.clear()
        keyboardBindings.clear()
        keyboardStateByActor.clear()
        controlInputIndices.clear()
        pointerServerIndices.clear()
        pointerBaselines.clear()
        pendingPointerControls.clear()
        pendingPhysicalActorReports.clear()
        if (!firstInitialization) {
          estimatedServerMinusClientMs = null
          estimatedOneWayMs = 0
          syncClock()
        }
      }

      function receiveActorRemoved({actor, serial, view_id}) {
        if (destroyed || !belongsToView({view_id})) return
        runtimeActivity = true
        const dependents = actorAdapter.getControlDependents?.(actor) ?? []
        if (!actorAdapter.removeActor?.(actor, serial)) return
        lastActorReports.delete(actor)
        pendingPhysicalActorReports.delete(actor)
        for (const key of logicalInputKeysByActor.get(actor) ?? []) {
          activeLogicalInputs.delete(key)
          lastReportedLogicalInputs.delete(key)
          pendingLogicalInputReports.delete(key)
        }
        logicalInputKeysByActor.delete(actor)
        for (const name of [...(keyboardStateByActor.get(actor) ?? [])]) forgetKeyboardState(actor, name)
        if (publicWindow) removeActorState(publicWindow, root, actor)
        for (const owner of dependents) {
          if (owner.actor !== actor) updateKeyboardAvailability(owner.actor, owner.names)
        }
      }

      function receiveActorControls(update) {
        if (destroyed || !belongsToView(update)) return
        runtimeActivity = true
        if (!actorAdapter.updateActorControls?.(update)) return
        if (publicWindow) publishActorState(publicWindow, root, update.actor,
          now => actorAdapter.getState(update.actor, now), {
            controls: {definitions: update.controls, inputs: update.control_inputs},
          })
        updateKeyboardAvailability(update.actor)
      }

      function receiveActorSnapshot(snapshot) {
        if (destroyed || !belongsToView(snapshot)) return
        runtimeActivity = true
        if (actorAdapter.acceptsSerial?.(snapshot.actor, snapshot.serial, snapshot.created === true) === false) return
        // Reject a conflicting creation before changing hook state or control indices.
        if (snapshot.created === true && actorAdapter.getSerial?.(snapshot.actor)) {
          actorAdapter.receiveSnapshot(snapshot, {clientNowMs: performance.now()})
          return
        }
        const snapshotControls = Object.entries(snapshot.controls || {})
        const staleControlSnapshot = snapshot.created !== true && snapshotControls.some(([name, control]) =>
          Number.isInteger(control?.input_index) &&
          control.input_index < (controlInputIndices.get(name) ?? 0))

        for (const [name, control] of snapshotControls) {
          if (Number.isInteger(control?.input_index)) {
            controlInputIndices.set(name, Math.max(controlInputIndices.get(name) ?? 0, control.input_index))
          }
        }

        if (staleControlSnapshot) {
          actorRenderer.render(snapshot.actor, performance.now())
          updateKeyboardAvailability(snapshot.actor)
          return
        }

        if (Number.isFinite(snapshot.actor_tick_interval_ms) && snapshot.actor_tick_interval_ms > 0) {
          const nextInterval = Math.max(1, Math.ceil(snapshot.actor_tick_interval_ms))
          if (nextInterval !== actorTickIntervalMs) {
            actorTickIntervalMs = nextInterval
            if (pointerFlushTimer !== null) {
              clearTimeout(pointerFlushTimer)
              pointerFlushTimer = null
              schedulePointerFlush()
            }
          }
        }

        if (!clockSyncStarted) syncClock()

        const clientNowMs = performance.now()
        const result = actorAdapter.receiveSnapshot(snapshot, {
          clientNowMs,
          serverMinusClientMs: estimatedServerMinusClientMs,
          beforeClientCorrection: correction => beforeClientCorrection?.({...correction, root}),
          afterClientCorrection: correction => afterClientCorrection?.({...correction, root}),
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
                correction: snapshot.correction,
                extrapolation: snapshot.extrapolation,
                course: snapshot.course,
              },
              server: {sample: result.serverSample, historicalValues: result.historicalValues, sameCourse: true},
              controls: {
                definitions: snapshot.controls,
                inputs: snapshot.control_inputs,
              },
            })
          actorRenderer.render(snapshot.actor, clientNowMs)
          updateKeyboardAvailability(snapshot.actor)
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
                correction: snapshot.correction,
                extrapolation: snapshot.extrapolation,
                course: snapshot.course,
              },
              server: {
                sample: result.serverSample,
                projectedValues: result.projectedServerValues,
                vectorActions: result.vectorActions,
                historicalValues: result.historicalValues,
              },
              controls: {
                definitions: snapshot.controls,
                inputs: snapshot.control_inputs,
              },
            })
        }
        if (result.accepted) actorRenderer.render(snapshot.actor, performance.now())
        updateKeyboardAvailability(snapshot.actor)
      }

      function reportActorSample(actor, logicalInputReport = null) {
        if (destroyed || typeof pushEvent !== "function") return false
        const now = performance.now()
        const state = actorAdapter.reportSample?.(actor, now) || actorAdapter.getState(actor, now)
        if (!state) return false
        const previousReport = lastActorReports.get(actor)
        if (previousReport !== undefined && now - previousReport < actorReportIntervalMs) return false

        const payload = {
          actor,
          serial: actorAdapter.getSerial?.(actor),
          sampled_at_ms: now,
          values: state.values,
          change_rates: state.changeRates,
        }
        if (logicalInputReport) {
          payload.control = logicalInputReport.control
          payload.input = logicalInputReport.logicalInput
        }
        if (estimatedServerMinusClientMs !== null) {
          payload.position_server_timestamp_ms = now + estimatedServerMinusClientMs
        } else {
          payload.position_age_ms = estimatedOneWayMs
        }

        try {
          pushEvent("lush:actor_sample", payload)
          lastActorReports.set(actor, now)
          if (logicalInputReport) {
            rememberLogicalInputKey(actor, logicalInputReport.key)
            lastReportedLogicalInputs.set(logicalInputReport.key, copyLogicalInput(logicalInputReport.logicalInput))
            pendingLogicalInputReports.delete(logicalInputReport.key)
          }
          return true
        } catch (_error) {
          return false
        }
      }

      function dispatchLogicalInput(
        type,
        control,
        logicalInput,
        actor = null,
        {phase = "change", report = true, reportFrameChanges = true, render = true, nowMs} = {},
      ) {
        if (destroyed) return false
        const commandLogicalInput = type === "logicalInput"
          ? {...logicalInput, ...(logicalInput?.fractions ? {fractions: {...logicalInput.fractions}} : {})}
          : null
        if (beforeLogicalInput) {
          logicalInput = beforeLogicalInput({control, logicalInput, source: type, phase, actor, root})
          if (logicalInput === false) return false
          if (logicalInput && typeof logicalInput.then === "function") {
            throw new TypeError("beforeLogicalInput must return synchronously")
          }
          if (type === "trigger" ? logicalInput !== null : !logicalInput || typeof logicalInput !== "object" || Array.isArray(logicalInput)) {
            throw new TypeError("beforeLogicalInput must return the logical input or false")
          }
        }
        if (type === "logicalInput") {
          const reportKey = commandLogicalInput &&
            JSON.stringify([actor, control, commandLogicalInput.kind, commandLogicalInput.name])
          const changedFrameInput = phase === "frame" && reportFrameChanges && reportKey &&
            !sameLogicalInput(lastReportedLogicalInputs.get(reportKey), logicalInput)
          const accepted = applyLogicalInput(actor, control, logicalInput, {report, render, nowMs})
          if (accepted && reportKey) rememberLogicalInputKey(actor, reportKey)
          const isOneShotDelta = commandLogicalInput?.kind === "attribute" &&
            Object.hasOwn(commandLogicalInput, "delta")
          if (accepted && report && reportKey) {
            lastReportedLogicalInputs.set(reportKey, copyLogicalInput(logicalInput))
            pendingLogicalInputReports.delete(reportKey)
          } else if (accepted && phase === "frame" && reportFrameChanges && reportKey) {
            if (changedFrameInput) {
              pendingLogicalInputReports.set(reportKey, {
                key: reportKey, actor, control, logicalInput: copyLogicalInput(logicalInput),
              })
              schedulePointerFlush()
            } else {
              pendingLogicalInputReports.delete(reportKey)
            }
          }
          if (accepted && commandLogicalInput && !isOneShotDelta) {
            activeLogicalInputs.set(reportKey, {
              actor, control, logicalInput: commandLogicalInput, reportFrameChanges,
            })
          }
          return accepted
        }
        if (type === "pointer") return applyPointerControl(control, logicalInput)
        if (type === "trigger") return applyTriggerControl(control)
        return false
      }

      function copyLogicalInput(logicalInput) {
        if (!logicalInput || typeof logicalInput !== "object") return logicalInput
        if (Array.isArray(logicalInput)) {
          return logicalInput.map(value => copyLogicalInput(value))
        }
        return Object.fromEntries(Object.entries(logicalInput).map(([key, value]) => [
          key,
          copyLogicalInput(value),
        ]))
      }

      function sameLogicalInput(left, right) {
        if (Object.is(left, right)) return true
        if (!left || !right || typeof left !== "object" || typeof right !== "object") return false
        if (Array.isArray(left) || Array.isArray(right)) {
          return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
            left.every((value, index) => sameLogicalInput(value, right[index]))
        }
        const leftKeys = Object.keys(left).sort()
        const rightKeys = Object.keys(right).sort()
        return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
          key === rightKeys[index] && sameLogicalInput(left[key], right[key]))
      }

      function reportLogicalInput(actor, control, logicalInput) {
        return dispatchLogicalInput("logicalInput", control, logicalInput, actor)
      }

      function mapAndDispatchPhysicalInput(event, kind, phase) {
        if (!mapPhysicalInput) return false
        const physicalInput = {
          kind,
          phase,
          key: event.key,
          code: event.code,
          button: kind === "mouse_button" || kind === "mouse_click" ? canonicalMouseButton(event.button) : undefined,
          movementX: event.movementX,
          movementY: event.movementY,
          buttons: event.buttons,
          target: event.target,
          event,
        }
        const result = mapPhysicalInput({
          physicalInput,
          root,
          heldKeys: [...heldKeys.values()].map(key => ({...key})),
          heldMouseButtons: [...heldMouseButtons],
        })
        if (result === null || result === undefined || result === false) return false
        if (result && typeof result.then === "function") {
          throw new TypeError("mapPhysicalInput must return synchronously")
        }
        const commands = Array.isArray(result) ? result : [result]
        let accepted = false
        for (const command of commands) {
          if (!command || typeof command !== "object" ||
              typeof command.control !== "string" || typeof command.actor !== "string" ||
              !command.logicalInput || typeof command.logicalInput !== "object") {
            throw new TypeError("mapPhysicalInput must return control, actor, and logicalInput commands or null")
          }
          const applied = dispatchLogicalInput("logicalInput", command.control, command.logicalInput, command.actor, {
            report: command.report !== false,
            reportFrameChanges: command.report !== false,
          })
          if (applied && command.report === false) {
            pendingPhysicalActorReports.add(command.actor)
            schedulePointerFlush()
          }
          accepted = applied || accepted
        }
        return accepted
      }

      function applyLogicalInput(actor, control, logicalInput, {report = true, render = true, nowMs = performance.now()} = {}) {
        if (destroyed || (report && typeof pushEvent !== "function")) return false
        const now = nowMs
        const result = actorAdapter.applyControlInput(actor, control, logicalInput, now)
        if (!result?.accepted) return false
        const reportState = report ? (actorAdapter.reportSample?.(actor, now) || result.state) : null
        if (publicWindow) {
          publishActorState(publicWindow, root, actor,
            nowMs => actorAdapter.getState(actor, nowMs), {
              lastLogicalInput: {control, logicalInput, sampledAtMs: now},
            })
        }
        if (render) actorRenderer.render(actor, now)
        if (!report) return true
        const payload = {
          actor,
          serial: actorAdapter.getSerial?.(actor),
          sampled_at_ms: now,
          values: reportState.values,
          change_rates: reportState.changeRates,
          control,
          input: logicalInput,
        }
        if (estimatedServerMinusClientMs !== null) {
          payload.position_server_timestamp_ms = now + estimatedServerMinusClientMs
        } else {
          payload.position_age_ms = estimatedOneWayMs
        }
        try {
          pushEvent("lush:actor_sample", payload, reply => {
            if (destroyed || reply?.accepted !== false || !reply.sample) return
            receiveActorSnapshot({actor, ...reply.sample})
          })
          return true
        } catch (_error) {
          return false
        }
      }

      function controlEntries(onlyActor = null, onlyNames = null) {
        if (!keyboardControlName) return []
        if (onlyActor) {
          const controls = !onlyNames || !actorAdapter.getControl ? actorAdapter.getControls(onlyActor) : null
          const entries = onlyNames
            ? onlyNames.filter(name => keyboardControlNameSet.has(name)).map(name => ({
                actor: onlyActor, name, control: actorAdapter.getControl
                  ? actorAdapter.getControl(onlyActor, name) : controls?.[name],
              }))
            : Object.entries(controls ?? {}).filter(([name]) => keyboardControlNameSet.has(name))
              .map(([name, control]) => ({actor: onlyActor, name, control}))
          return entries.filter(({control}) => control?.type === "keyboard")
        }
        const entries = []
        for (const actor of actorAdapter.listActors()) {
          entries.push(...controlEntries(actor))
        }
        return entries
      }

      function physicalInputBindings(control) {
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

      function keyIdentity(event) {
        if (typeof event.code === "string" && event.code.length > 0) return `code:${event.code}`
        if (typeof event.key === "string" && event.key.length > 0) return `key:${event.key}`
        return null
      }

      function activePhysicalInputs(keys = heldKeys, buttons = heldMouseButtons) {
        const identities = []
        for (const event of keys.values()) identities.push(...keyboardIdentities(event))
        return new Set([
          ...identities,
          ...[...buttons].map(button => `mouse_button:${button}`),
        ])
      }

      function vectorFractions(actor, vectorName, control, active = activePhysicalInputs(), blocked = new Set()) {
        const members = actorAdapter.getVectors(actor)?.[vectorName]
        if (!members) return null
        const fractions = Object.fromEntries(members.map(member => [member, 0]))
        const bindings = physicalInputBindings(control)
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

      function scalarRate(actor, attribute, control, active = activePhysicalInputs(), blocked = new Set()) {
        const base = actorAdapter.getChangeRateBases(actor)?.[attribute]
        if (!Number.isFinite(base)) return null
        let fraction = 0
        for (const identity of active) {
          if (blocked.has(identity)) continue
          for (const binding of physicalInputBindings(control)) {
            if (binding.identity === identity && binding.dimension === undefined && binding.dimensionIndex === undefined) {
              fraction += binding.amount
            }
          }
        }
        return fraction * base
      }

      function updateLogicalInputsFromHeldState({resume = false, waitForFreshPress = false, onlyActor = null, onlyName = null} = {}) {
        for (const {actor, control, name} of controlEntries(onlyActor, onlyName ? [onlyName] : null)) {
          const availabilityKey = JSON.stringify([actor, name])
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
              const fractions = vectorFractions(actor, input.name, control, activePhysicalInputs(), blocked)
              if (!fractions) continue
              reportLogicalInput(actor, name, {kind: "vector", name: input.name, fractions})
            } else if (input.kind === "attribute") {
              const change_rate = scalarRate(actor, input.name, control, activePhysicalInputs(), blocked)
              if (change_rate === null) continue
              reportLogicalInput(actor, name, {kind: "attribute", name: input.name, change_rate})
            }
          }
        }
      }

      function refreshActiveLogicalInputs(nowMs) {
        if (destroyed) return
        for (const {actor, control, logicalInput, reportFrameChanges} of activeLogicalInputs.values()) {
          const configured = actorAdapter.getControls(actor)?.[control]
          if (!configured || configured.enabled === false) continue
          const active = logicalInput.kind === "vector"
            ? Object.values(logicalInput.fractions || {}).some(fraction => fraction !== 0)
            : logicalInput.kind === "attribute" && Number.isFinite(logicalInput.change_rate) && logicalInput.change_rate !== 0
          if (active) {
            dispatchLogicalInput("logicalInput", control, logicalInput, actor,
              {phase: "frame", report: false, reportFrameChanges, render: false, nowMs})
          }
        }
      }

      function hasActiveLogicalInputs() {
        for (const {actor, control, logicalInput} of activeLogicalInputs.values()) {
          const configured = actorAdapter.getControls(actor)?.[control]
          if (!configured || configured.enabled === false) continue
          if (logicalInput.kind === "vector" && Object.values(logicalInput.fractions || {}).some(fraction => fraction !== 0)) return true
          if (logicalInput.kind === "attribute" && Number.isFinite(logicalInput.change_rate) && logicalInput.change_rate !== 0) return true
        }
        return false
      }

      function updateKeyboardAvailability(onlyActor = null, onlyNames = null) {
        if (!keyboardControlName) return
        const entries = controlEntries(onlyActor, onlyNames)
        const seen = new Set(entries.map(({name}) => name))
        if (onlyActor) {
          const existing = onlyNames ?? [...(keyboardStateByActor.get(onlyActor) ?? [])]
          for (const name of existing) if (!seen.has(name)) forgetKeyboardState(onlyActor, name)
        }
        for (const {actor, control, name} of entries) {
          let names = keyboardStateByActor.get(actor)
          if (!names) keyboardStateByActor.set(actor, names = new Set())
          names.add(name)
          const key = JSON.stringify([actor, name])
          const enabled = control.enabled !== false
          const wasEnabled = controlAvailability.get(key)
          const bindings = JSON.stringify(physicalInputBindings(control))
          const previousBindings = keyboardBindings.get(key)
          controlAvailability.set(key, enabled)
          keyboardBindings.set(key, bindings)
          if (enabled && wasEnabled === false) {
            updateLogicalInputsFromHeldState({
              resume: control.resume_held_keys !== false,
              waitForFreshPress: control.resume_held_keys === false,
              onlyActor: actor,
              onlyName: name,
            })
          } else if (enabled && previousBindings !== undefined && previousBindings !== bindings) {
            updateLogicalInputsFromHeldState({onlyActor: actor, onlyName: name})
          }
        }
      }

      function matchesKeyEvent(event) {
        const key = keyIdentity(event)
        const identities = keyboardIdentities(event)
        return (key !== null && heldKeys.has(key)) || controlEntries().some(({control}) =>
          physicalInputBindings(control).some(binding => identities.includes(binding.identity)))
      }

      function onKeyDown(event) {
        if (event.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || "")) return
        const key = keyIdentity(event)
        if (key !== null && !heldKeys.has(key) && (mapPhysicalInput || keyboardControlName && matchesKeyEvent(event))) {
          heldKeys.set(key, {key: event.key, code: event.code})
          if (keyboardControlName && matchesKeyEvent(event)) updateLogicalInputsFromHeldState()
        }
        mapAndDispatchPhysicalInput(event, "key", "press")
      }

      function onKeyUp(event) {
        const key = keyIdentity(event)
        const held = key === null ? null : heldKeys.get(key)
        const handled = keyboardControlName && matchesKeyEvent(event)
        if (key !== null && (mapPhysicalInput || handled)) heldKeys.delete(key)
        if (handled) {
          const releasedIdentities = new Set([...keyboardIdentities(event), ...(held ? keyboardIdentities(held) : [])])
          for (const blocked of blockedHeldKeys.values()) {
            for (const identity of releasedIdentities) blocked.delete(identity)
          }
          updateLogicalInputsFromHeldState()
        }
        mapAndDispatchPhysicalInput(event, "key", "release")
      }

      function canonicalMouseButton(button) {
        if (button === 0 || button === "0") return "left"
        if (button === 1 || button === "1") return "middle"
        if (button === 2 || button === "2") return "right"
        return null
      }

      function mouseButtonIsBound(button) {
        const identity = `mouse_button:${button}`
        return controlEntries().some(({control}) => physicalInputBindings(control).some(binding => binding.identity === identity))
      }

      function onMouseDown(event) {
        const button = canonicalMouseButton(event.button)
        const handled = keyboardControlName && button && mouseButtonIsBound(button)
        if (button && !heldMouseButtons.has(button) && (mapPhysicalInput || handled)) heldMouseButtons.add(button)
        if (handled) updateLogicalInputsFromHeldState()
        mapAndDispatchPhysicalInput(event, "mouse_button", "press")
      }

      function onMouseUp(event) {
        const button = canonicalMouseButton(event.button)
        const handled = keyboardControlName && button && (heldMouseButtons.has(button) || mouseButtonIsBound(button))
        if (button && (mapPhysicalInput || handled)) heldMouseButtons.delete(button)
        if (handled) {
          for (const blocked of blockedHeldKeys.values()) blocked.delete(`mouse_button:${button}`)
          updateLogicalInputsFromHeldState()
        }
        mapAndDispatchPhysicalInput(event, "mouse_button", "release")
      }

      function onMouseMove(event) {
        mapAndDispatchPhysicalInput(event, "pointer_move", "change")
      }

      function onWindowBlur() {
        heldKeys.clear()
        heldMouseButtons.clear()
        for (const blocked of blockedHeldKeys.values()) blocked.clear()
        updateLogicalInputsFromHeldState()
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

      function pushControlEvent(eventName, payload, name, index, actor) {
        try {
          pushEvent(eventName, payload, reply => {
            if (actorAdapter.getSerial?.(actor) === payload.serial) reconcileControlReply(name, index, reply)
          })
          return true
        } catch (_error) {
          return false
        }
      }

      function schedulePointerFlush() {
        if (destroyed || pointerFlushTimer !== null ||
            pendingPointerControls.size === 0 && pendingPhysicalActorReports.size === 0 &&
            pendingLogicalInputReports.size === 0) return
        pointerFlushTimer = setTimeout(flushPointerControls, actorTickIntervalMs)
      }

      function flushPointerControls() {
        pointerFlushTimer = null
        if (destroyed) return
        const pending = [...pendingPointerControls.entries()]
        pendingPointerControls.clear()
        for (const [name, event] of pending) {
          if (actorAdapter.getSerial?.(event.actor) !== event.serial) continue
          pushControlEvent("lush:control_pointer", {
            control: name,
            input_index: event.index,
            serial: event.serial,
            ...(event.revision ? {revision: event.revision} : {}),
            ...event.movement,
          }, name, event.index, event.actor)
        }
        const reportedActors = new Set()
        for (const inputReport of pendingLogicalInputReports.values()) {
          if (reportActorSample(inputReport.actor, inputReport)) reportedActors.add(inputReport.actor)
        }
        for (const actor of pendingPhysicalActorReports) {
          if (!reportedActors.has(actor)) reportActorSample(actor)
        }
        pendingPhysicalActorReports.clear()
        schedulePointerFlush()
      }

      function queuePointerControl(name, control, index, movement, serial, actor) {
        const previous = pendingPointerControls.get(name)
        if (control.mode === "displacement" && previous?.mode === "displacement" &&
            previous.revision === control.revision && previous.serial === serial) {
          movement = {
            delta: [
              previous.movement.delta[0] + movement.delta[0],
              previous.movement.delta[1] + movement.delta[1],
            ],
          }
        }
        pendingPointerControls.set(name, {mode: control.mode, index, movement, revision: control.revision, serial, actor})
        schedulePointerFlush()
      }

      function triggerControl(name) {
        return dispatchLogicalInput("trigger", name, null)
      }

      function applyTriggerControl(name) {
        const selected = controlConfig(name, "trigger")
        if (!selected) return false
        const {control} = selected
        const courses = Array.isArray(control.courses) ? control.courses : []
        if (courses.length === 0 || typeof control.course_id_prefix !== "string" || control.course_id_prefix.length === 0) return false
        const inputIndex = nextControlIndex(name, control)
        const selectedCourse = courses[(inputIndex - 1) % courses.length]
        const actor = selectedCourse?.actor
        const definition = selectedCourse?.definition
        if (!selectedCourse?.serial || actorAdapter.getSerial?.(actor) !== selectedCourse.serial) return false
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
          lastLogicalInput: {control: name, inputIndex, sampledAtMs: now},
        })
        pushControlEvent("lush:control_trigger", {
          control: name,
          input_index: inputIndex,
          serial: selectedCourse.serial,
          ...(control.revision ? {revision: control.revision} : {}),
          ...(precedingCourse ? {preceding_course: precedingCourse} : {}),
        }, name, inputIndex, actor)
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
        return dispatchLogicalInput("pointer", name, movement)
      }

      function applyPointerControl(name, movement) {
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
        let serial, actor
        for (const input of control.inputs || []) {
          if (input.kind !== "vector" || !input.serial || actorAdapter.getSerial?.(input.actor) !== input.serial) continue
          serial = input.serial
          actor = input.actor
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
              lastLogicalInput: {control: name, inputIndex: index, sampledAtMs: now},
            })
          }
        }
        if (!payloadValue) return false
        queuePointerControl(name, control, index, payloadValue, serial, actor)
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
        if (destroyed || typeof pushEvent !== "function") return
        clockSyncStarted = true
        clearTimeout(clockSyncTimer)
        const generation = ++clockSyncGeneration
        const startedAt = performance.now()
        const measurements = []

        function measure() {
          if (destroyed || generation !== clockSyncGeneration) return
          const sentAt = performance.now()
          try {
            pushEvent("lush:clock_ping", {}, reply => {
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
        runtimeEpoch++
        clockSyncGeneration++
        clearTimeout(clockSyncTimer)
        clearTimeout(pointerFlushTimer)
        pointerFlushTimer = null
        pendingPointerControls.clear()
        pendingPhysicalActorReports.clear()
        pendingLogicalInputReports.clear()
        activeLogicalInputs.clear()
        lastReportedLogicalInputs.clear()
        for (const ref of [actorInitializedRef, actorSnapshotRef, actorRemovedRef, actorControlsRef]) {
          if (ref) hook.removeHandleEvent?.(ref)
        }
        actorInitializedRef = actorSnapshotRef = actorRemovedRef = actorControlsRef = null
        actorRenderer.destroy()
        if (publicWindow) removeActorView(publicWindow, root)
        controller?.remove()
        root.removeEventListener("click", onClick)
        root.removeEventListener("pointermove", onPointerMove)
        root.removeEventListener("pointerleave", resetPointerBaseline, true)
        root.removeEventListener("pointercancel", resetPointerBaseline)
        unregisterControlHandlers?.()
        unregisterControlHandlers = null
        keyboardTarget.removeEventListener?.("keydown", onKeyDown)
        keyboardTarget.removeEventListener?.("keyup", onKeyUp)
        keyboardTarget.removeEventListener?.("mousedown", onMouseDown)
        keyboardTarget.removeEventListener?.("mouseup", onMouseUp)
        keyboardTarget.removeEventListener?.("mousemove", onMouseMove)
        globalThis.window?.removeEventListener?.("blur", onWindowBlur)
        if (rootCleanups.get(root) === cleanup) rootCleanups.delete(root)
        lastActorReports.clear()
        heldKeys.clear()
        heldMouseButtons.clear()
        activeLogicalInputs.clear()
        logicalInputKeysByActor.clear()
        blockedHeldKeys.clear()
        controlAvailability.clear()
        keyboardBindings.clear()
        keyboardStateByActor.clear()
      }

      function onClick(event) {
        mapAndDispatchPhysicalInput(event, "mouse_click", "press")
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
      }

      this._lushActor = {
        cleanup,
        syncClock,
        needsClockSync: () => !clockSyncStarted,
        actorAdapter,
        actorRenderer,
        reportActorSample,
        reportLogicalInput,
      }
      rootCleanups.set(root, cleanup)
      root.addEventListener("click", onClick)
      root.addEventListener("pointermove", onPointerMove)
      root.addEventListener("pointerleave", resetPointerBaseline, true)
      root.addEventListener("pointercancel", resetPointerBaseline)
      syncClock()
      actorInitializedRef = hook.handleEvent?.("lush:actor_runtime_initialized", receiveRuntimeInitialized) || null
      actorSnapshotRef = hook.handleEvent?.("lush:actor_snapshot", receiveActorSnapshot) || null
      actorRemovedRef = hook.handleEvent?.("lush:actor_removed", receiveActorRemoved) || null
      actorControlsRef = hook.handleEvent?.("lush:actor_controls", receiveActorControls) || null
      if (publicWindow) {
        unregisterControlHandlers = registerControlHandlers(publicWindow, root, {
          supports(method, name) {
            const type = method === "trigger" ? "trigger" : method === "pointer" ? "mousemove" : null
            return Boolean(controlConfig(name, type))
          },
          trigger: triggerControl,
          logicalInput: (name, actor, logicalInput) => reportLogicalInput(actor, name, logicalInput),
          pointer: pointerControl,
        })
      }
      if (keyboardControlName || mapPhysicalInput) {
        keyboardTarget.addEventListener?.("keydown", onKeyDown)
        keyboardTarget.addEventListener?.("keyup", onKeyUp)
        keyboardTarget.addEventListener?.("mousedown", onMouseDown)
        keyboardTarget.addEventListener?.("mouseup", onMouseUp)
        if (mapPhysicalInput) keyboardTarget.addEventListener?.("mousemove", onMouseMove)
        globalThis.window?.addEventListener?.("blur", onWindowBlur)
        if (keyboardControlName) updateKeyboardAvailability()
      }
    },

    updated() {
      this._lushActor?.actorRenderer.refresh()
      if (this._lushActor?.needsClockSync()) this._lushActor.syncClock()
    },

    reconnected() {
      this._lushActor?.syncClock()
    },

    destroyed() {
      this._lushActor?.cleanup()
      this._lushActor = null
    },
  }
}
