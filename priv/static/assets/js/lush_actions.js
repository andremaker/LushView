const ACTION_EVENT = "lush:action"
const PREVIEW_TIMEOUT_MS = 10_000
let nextRequestId = 1
const rootCleanups = new WeakMap()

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

function targetFor(root, id) {
  if (!id) return null
  if (root.id === id) return root
  return [...root.querySelectorAll("[id]")].find(element => element.id === id) || null
}

function requestId() {
  return `lush-${Date.now()}-${nextRequestId++}`
}

export function createLushActionsHook({previewLinearAction, resolveLinearActionPreview}) {
  return {
    mounted() {
      this._lushActions?.cleanup()
      const hook = this
      const root = this.el
      rootCleanups.get(root)?.()
      const pending = new Map()
      let destroyed = false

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

      function cleanup() {
        if (destroyed) return
        destroyed = true
        root.removeEventListener("click", onClick)
        root.removeEventListener("lush:action:handoff", onHandoff)
        if (rootCleanups.get(root) === cleanup) rootCleanups.delete(root)
        for (const [id, request] of pending) {
          clearTimeout(request.timer)
          if (request.previewed) resolveLinearActionPreview(request.target, id, false)
        }
        pending.clear()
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

        const id = requestId()
        event.preventDefault()
        for (const [priorId, request] of pending) {
          if (request.target === target) {
            clearTimeout(request.timer)
            pending.delete(priorId)
          }
        }
        const previewed = previewLinearAction(target, id, velocity)
        const timer = setTimeout(() => {
          pending.delete(id)
          if (previewed) resolveLinearActionPreview(target, id, false)
        }, PREVIEW_TIMEOUT_MS)
        pending.set(id, {target, timer, previewed})

        try {
          const payload = {id, action, target: target.id}
          if (action === "linear") payload.velocity = velocity
          hook.pushEvent(ACTION_EVENT, payload, reply => {
            if (destroyed || !reply || reply.id !== id) return
            finish(id, reply.accepted === true)
          })
        } catch (_error) {
          finish(id, false)
        }
      }

      this._lushActions = {cleanup}
      rootCleanups.set(root, cleanup)
      root.addEventListener("click", onClick)
      root.addEventListener("lush:action:handoff", onHandoff)
    },

    destroyed() {
      this._lushActions?.cleanup()
      this._lushActions = null
    },
  }
}
