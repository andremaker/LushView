const ACTION_EVENT = "lush:action"
let nextRequestId = 1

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

export function createLushKeyboardVectorsHook({
  keys = DEFAULT_KEYS,
  speed = 180,
  previewLinearAction,
  resolveLinearActionPreview,
} = {}) {
  return {
    mounted() {
      this._lushKeyboardVectors?.cleanup()
      const root = this.el
      let configuredKeys = Object.fromEntries(
        Object.keys(DEFAULT_KEYS).map(direction => [
          direction,
          root.dataset[`key${direction[0].toUpperCase()}${direction.slice(1)}`] || keys[direction],
        ]),
      )
      const target = root.dataset.keyTarget
      const speedPxPerSecond = Number(root.dataset.keySpeed ?? speed)
      const pressed = new Set()
      const pendingPreviews = new Map()
      let destroyed = false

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
        const payload = {
          id,
          action,
          target,
          ...(action === "linear" ? {velocity: vector} : {}),
        }
        for (const [previousId, previousElement] of pendingPreviews) {
          resolveLinearActionPreview?.(previousElement, previousId, false)
        }
        pendingPreviews.clear()
        const element = targetElement()
        const previewed = Boolean(element && previewLinearAction?.(element, id, vector))
        if (previewed) pendingPreviews.set(id, element)
        try {
          this.pushEvent(ACTION_EVENT, payload, reply => {
            const accepted = reply?.accepted === true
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
