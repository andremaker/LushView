import {logicalBounds, logicalMotion, logicalPosition} from "./lush_renderer.js"

const ACTION_EVENT = "lush:action"
let nextRequestId = 1
let nextInputIndex = 1

const DEFAULT_KEYS = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
}

function ignoredTarget(target) {
  return ["INPUT", "SELECT", "TEXTAREA"].includes(target?.tagName) ||
    target?.isContentEditable
}

function reportedPosition(target) {
  const logical = logicalPosition(target)
  if (logical) return logical
  const attributes = (target?.getAttribute?.("lush-extrapolate") || "").trim().split(/\s+/).filter(Boolean)
  if (attributes.length !== 2) return null
  const values = attributes.map(attribute => target.getAttribute(attribute))
  if (values.some(value => value === null)) return null
  const position = values.map(Number)
  return position.every(Number.isFinite) ? position : null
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

function emitMovementTelemetry(element, phase, event, payload) {
  element?.dispatchEvent?.(new CustomEvent("lush:movement-telemetry", {
    bubbles: true,
    detail: {phase, event, payload},
  }))
}

export function createLushKeyboardVectorsHook({
  keys = DEFAULT_KEYS,
  speed,
  previewLinearAction,
  resolveLinearActionPreview,
} = {}) {
  return {
    mounted() {
      this._lushKeyboardVectors?.cleanup()
      const root = this.el.hasAttribute?.("data-lush-controller") ? this.el.parentElement : this.el
      let configuredKeys = Object.fromEntries(
        Object.keys(DEFAULT_KEYS).map(direction => [
          direction,
          root.dataset[`key${direction[0].toUpperCase()}${direction.slice(1)}`] || keys[direction],
        ]),
      )
      const target = root.dataset.keyTarget
      const speedPxPerSecond = Number(root.dataset.keySpeed ?? speed)
      if (target && (!Number.isFinite(speedPxPerSecond) || speedPxPerSecond <= 0)) {
        throw new Error("Lush keyboard movement requires a positive base speed via data-key-speed or the hook option.")
      }
      const pressed = new Set()
      const pendingPreviews = new Map()
      let destroyed = false
      let latestActionId = null
      let acceptedAction = null
      let reportTimer

      const reportPosition = () => {
        if (destroyed) return
        const action = acceptedAction
        const element = targetElement()
        if (action && reconciliationMode(element) === "client-responsive") {
          const motion = logicalMotion(element)
          if (motion) {
            const payload = {
              id: action.id,
              target,
              position: motion.position,
              velocity: motion.velocity,
              bounds: logicalBounds(element),
              position_timestamp_ms: performance.now(),
              ...root.__lushPositionTiming?.(),
            }
            emitMovementTelemetry(element, "sent", "lush:position_ping", payload)
            try {
              const pending = this.pushEvent("lush:position_ping", payload)
              Promise.resolve(pending).then(reply => {
                emitMovementTelemetry(element, "received", "lush:position_ping", reply)
              }).catch(error => {
                emitMovementTelemetry(element, "failed", "lush:position_ping", {
                  id: payload.id,
                  position_timestamp_ms: payload.position_timestamp_ms,
                  error: error.message,
                })
              })
            } catch (error) {
              emitMovementTelemetry(element, "failed", "lush:position_ping", {
                id: payload.id,
                position_timestamp_ms: payload.position_timestamp_ms,
                error: error.message,
              })
            }
          }
        }
        if (!destroyed) {
          reportTimer = setTimeout(reportPosition, acceptedAction?.velocity.some(value => value !== 0) ? 100 : 500)
        }
      }

      const targetElement = () => root.id === target
        ? root
        : [...root.querySelectorAll("[id]")].find(element => element.id === target) || null
      const sendVector = () => {
        if (destroyed || !target || !Number.isFinite(speedPxPerSecond) || speedPxPerSecond <= 0) return
        const x = Number(pressed.has(configuredKeys.right)) - Number(pressed.has(configuredKeys.left))
        const y = Number(pressed.has(configuredKeys.down)) - Number(pressed.has(configuredKeys.up))
        const magnitude = Math.hypot(x, y)
        const action = magnitude === 0 ? "stop" : "linear"
        const vector = magnitude === 0
          ? [0, 0]
          : [x / magnitude * speedPxPerSecond, y / magnitude * speedPxPerSecond]
        const id = `lush-key-${Date.now()}-${nextRequestId++}`
        latestActionId = id
        acceptedAction = null
        const element = targetElement()
        const position = reportedPosition(element)
        const positionTimestampMs = performance.now()
        const positionTiming = root.__lushPositionTiming?.() || {position_age_ms: 0}
        const reconciliationWindowMs = reconciliationWindow(element)
        const reconciliationModeValue = reconciliationMode(element)
        const payload = {
          id,
          action,
          target,
          input_index: nextInputIndex++,
          ...(action === "linear" ? {velocity: vector} : {}),
          ...(position ? {
            position,
            position_timestamp_ms: positionTimestampMs,
            ...positionTiming,
          } : {}),
          ...(element && logicalBounds(element) ? {bounds: logicalBounds(element)} : {}),
          ...(reconciliationWindowMs !== null ? {reconciliation_window_ms: reconciliationWindowMs} : {}),
          ...(reconciliationModeValue ? {reconciliation_mode: reconciliationModeValue} : {}),
        }
        emitMovementTelemetry(element, "sent", ACTION_EVENT, payload)
        for (const [previousId, previousElement] of pendingPreviews) {
          resolveLinearActionPreview?.(previousElement, previousId, false)
        }
        pendingPreviews.clear()
        const previewed = Boolean(element && previewLinearAction?.(element, id, vector))
        if (previewed) pendingPreviews.set(id, element)
        try {
          this.pushEvent(ACTION_EVENT, payload, reply => {
            emitMovementTelemetry(element, "received", ACTION_EVENT, reply)
            if (destroyed) return
            const accepted = reply?.accepted === true
            if (id === latestActionId && accepted) acceptedAction = {id, velocity: vector}
            if (!accepted && previewed) {
              resolveLinearActionPreview?.(element, id, false)
              pendingPreviews.delete(id)
            } else if (accepted && previewed) {
              resolveLinearActionPreview?.(element, id, true)
            }
          })
        } catch (_error) {
          if (previewed) {
            resolveLinearActionPreview?.(element, id, false)
            pendingPreviews.delete(id)
          }
        }
      }

      const schemeSelect = root.querySelector("[data-key-scheme]")
      const onSchemeChange = () => {
        configuredKeys = schemeSelect.value === "wasd"
          ? {up: "KeyW", down: "KeyS", left: "KeyA", right: "KeyD"}
          : Object.fromEntries(
            Object.keys(DEFAULT_KEYS).map(direction => [
              direction,
              root.dataset[`key${direction[0].toUpperCase()}${direction.slice(1)}`] || keys[direction],
            ]),
          )
        pressed.clear()
        sendVector()
      }
      const onKeyDown = event => {
        if (!target || !Object.values(configuredKeys).includes(event.code) || ignoredTarget(event.target)) return
        event.preventDefault()
        if (pressed.has(event.code)) return
        pressed.add(event.code)
        sendVector()
      }
      const onKeyUp = event => {
        if (!pressed.delete(event.code)) return
        sendVector()
      }
      const releaseAll = () => {
        if (pressed.size === 0) return
        pressed.clear()
        sendVector()
      }
      const onHandoff = event => {
        const id = event.detail?.id
        const element = pendingPreviews.get(id)
        if (!element) return
        resolveLinearActionPreview?.(element, id, true)
        pendingPreviews.delete(id)
      }
      const onScopedKeyDown = event => onKeyDown(event)
      const onScopedKeyUp = event => onKeyUp(event)

      reportTimer = setTimeout(reportPosition, 500)
      schemeSelect?.addEventListener("change", onSchemeChange)
      root.addEventListener("lush:action:handoff", onHandoff)
      document.addEventListener("keydown", onScopedKeyDown)
      document.addEventListener("keyup", onScopedKeyUp)
      window.addEventListener("blur", releaseAll)
      window.addEventListener("pagehide", releaseAll)
      this._lushKeyboardVectors = {
        cleanup() {
          if (destroyed) return
          destroyed = true
          clearTimeout(reportTimer)
          schemeSelect?.removeEventListener("change", onSchemeChange)
          root.removeEventListener("lush:action:handoff", onHandoff)
          for (const [id, element] of pendingPreviews) resolveLinearActionPreview?.(element, id, false)
          pendingPreviews.clear()
          document.removeEventListener("keydown", onScopedKeyDown)
          document.removeEventListener("keyup", onScopedKeyUp)
          window.removeEventListener("blur", releaseAll)
          window.removeEventListener("pagehide", releaseAll)
          pressed.clear()
        },
      }
    },

    destroyed() {
      this._lushKeyboardVectors?.cleanup()
      this._lushKeyboardVectors = null
    },
  }
}
