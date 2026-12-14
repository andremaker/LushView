/** Render named actor state into component roots using the shared logical runtime. */
export function createActorRenderer({root, getActorState, beforeUpdate, onUpdate, onBindingUpdate} = {}) {
  if (!root || typeof root.querySelectorAll !== "function") {
    throw new TypeError("actor renderer requires a queryable LiveView root")
  }
  if (typeof getActorState !== "function") {
    throw new TypeError("actor renderer requires a logical actor state reader")
  }
  for (const [name, callback] of Object.entries({beforeUpdate, onUpdate})) {
    if (callback !== undefined && typeof callback !== "function") throw new TypeError(`${name} must be a function`)
  }
  if (onBindingUpdate !== undefined && typeof onBindingUpdate !== "function") {
    throw new TypeError("onBindingUpdate must be a function")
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
      for (const [actorAttribute, binding] of Object.entries(bindings)) {
        const value = state.values?.[actorAttribute]
        if (!Number.isFinite(value)) continue
        hasMappedBinding = true
        if (typeof binding === "string") {
          const current = element.getAttribute(binding)
          if (current === null) continue
          const rendered = String(value)
          if (current !== rendered) {
            const update = {element, actor, attribute: actorAttribute, binding, value}
            if (beforeUpdate?.(update) !== false) {
              element.setAttribute(binding, rendered)
              onUpdate?.(update)
              onBindingUpdate?.(update)
            }
          }
        } else {
          const {component, axis} = binding || {}
          if (typeof component !== "string" || !["x", "y", "z"].includes(axis)) continue
          const current = element.getAttribute(component)
          if (current === null) continue
          const currentValue = typeof current === "object" ? current[axis] : undefined
          if (currentValue !== value) {
            const update = {element, actor, attribute: actorAttribute, binding, value}
            if (beforeUpdate?.(update) !== false) {
              element.setAttribute(component, axis, value)
              onUpdate?.(update)
              onBindingUpdate?.(update)
            }
          }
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
    return Object.fromEntries(Object.entries(value).filter(([actorAttribute, binding]) =>
      typeof actorAttribute === "string" && (
        (typeof binding === "string" && binding.length > 0) ||
        (binding && typeof binding === "object" && !Array.isArray(binding) &&
         typeof binding.component === "string" && ["x", "y", "z"].includes(binding.axis))
      ),
    ))
  } catch (_error) {
    return {}
  }
}

/** Preserve actor-rendered attributes across a matching LiveView patch. */
export function preserveActorAttributes(from, to) {
  if (!from?.isConnected || typeof to?.getAttribute !== "function" ||
      from.tagName !== to.tagName || (from.id && to.id && from.id !== to.id)) return false

  const actor = from.getAttribute?.("data-lush-actor")
  if (!actor || to.getAttribute("data-lush-actor") !== actor) return false

  const currentBindings = parseBindings(from)
  const nextBindings = parseBindings(to)
  let preserved = false

  for (const [attribute, binding] of Object.entries(nextBindings)) {
    const currentBinding = currentBindings[attribute]
    const sameBinding = typeof binding === "string"
      ? binding === currentBinding
      : binding?.component === currentBinding?.component && binding?.axis === currentBinding?.axis
    if (!sameBinding) continue

    if (typeof binding === "string") {
      const current = from.getAttribute(binding)
      if (current !== null && to.getAttribute(binding) !== null) {
        to.setAttribute(binding, current)
        preserved = true
      }
      continue
    }

    const current = from.getAttribute(binding.component)
    if (current && typeof current === "object" && current[binding.axis] !== undefined &&
        to.getAttribute(binding.component) !== null) {
      to.setAttribute(binding.component, binding.axis, current[binding.axis])
      preserved = true
    }
  }

  return preserved
}
