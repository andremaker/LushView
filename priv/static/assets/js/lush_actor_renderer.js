/** Render named actor state into component roots using the shared logical runtime. */
export function createActorRenderer({root, getActorState} = {}) {
  if (!root || typeof root.querySelectorAll !== "function") {
    throw new TypeError("actor renderer requires a queryable LiveView root")
  }
  if (typeof getActorState !== "function") {
    throw new TypeError("actor renderer requires a logical actor state reader")
  }

  let destroyed = false
  let frameHandle = null
  const activeActors = new Set()

  function viewOwner(element) {
    return element?.closest?.("[data-phx-session], [data-phx-main]") ?? null
  }

  function boundElements() {
    const elements = root.matches?.("[data-lush-actor]") ? [root] : []
    elements.push(...root.querySelectorAll("[data-lush-actor]"))
    return [...new Set(elements)]
  }

  function elementsFor(actor) {
    const rootOwner = viewOwner(root)
    return boundElements().filter(element =>
      element?.isConnected !== false &&
      (!root.contains || root.contains(element)) &&
      viewOwner(element) === rootOwner &&
      element.getAttribute("data-lush-actor") === actor,
    )
  }

  function renderActor(actor, nowMs) {
    const elements = elementsFor(actor)
    if (elements.length === 0) return false
    const state = getActorState(actor, nowMs)
    if (!state) return false

    let movingBinding = false
    let hasMappedBinding = false

    for (const element of elements) {
      const bindings = parseBindings(element)
      for (const [actorAttribute, domAttribute] of Object.entries(bindings)) {
        const value = state.values?.[actorAttribute]
        const current = element.getAttribute(domAttribute)
        if (!Number.isFinite(value) || current === null) continue
        hasMappedBinding = true
        const rendered = String(value)
        if (current !== rendered) {
          element.setAttribute(domAttribute, rendered)
        }

        const rate = state.changeRates?.[actorAttribute]
        if (Number.isFinite(rate) && rate !== 0) movingBinding = true
      }
    }

    return movingBinding || (hasMappedBinding && state.courseActive === true)
  }

  function schedule() {
    if (!destroyed && frameHandle === null && activeActors.size > 0 &&
        typeof globalThis.requestAnimationFrame === "function") {
      frameHandle = globalThis.requestAnimationFrame(renderFrame)
    }
  }

  function renderFrame(nowMs) {
    frameHandle = null
    if (destroyed) return
    for (const actor of [...activeActors]) {
      if (!renderActor(actor, nowMs)) activeActors.delete(actor)
    }
    schedule()
  }

  function render(actor, nowMs = performance.now()) {
    if (destroyed || typeof actor !== "string" || actor.length === 0 || !Number.isFinite(nowMs)) return false
    if (renderActor(actor, nowMs)) activeActors.add(actor)
    else activeActors.delete(actor)
    schedule()
    return true
  }

  function refresh(nowMs = performance.now()) {
    if (destroyed || !Number.isFinite(nowMs)) return false
    const actors = new Set(activeActors)
    for (const element of boundElements()) {
      if (element?.isConnected === false) continue
      const actor = element.getAttribute("data-lush-actor")
      if (actor) actors.add(actor)
    }
    for (const actor of actors) render(actor, nowMs)
    return true
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    if (frameHandle !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(frameHandle)
    }
    frameHandle = null
    activeActors.clear()
  }

  return {render, refresh, destroy}
}

export function parseBindings(element) {
  const raw = element?.getAttribute?.("data-lush-bindings")
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([actorAttribute, domAttribute]) =>
      typeof actorAttribute === "string" && typeof domAttribute === "string" && domAttribute.length > 0,
    ))
  } catch (_error) {
    return {}
  }
}
