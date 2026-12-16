/** Render named actor state into component roots using the shared logical runtime. */
export function createActorRenderer({root, getActorState, getActorSerial = () => null, beforeUpdate, onUpdate, onBindingUpdate, onFrame, shouldRunFrame} = {}) {
  if (!root || typeof root.querySelectorAll !== "function") {
    throw new TypeError("actor renderer requires a queryable LiveView root")
  }
  if (typeof getActorState !== "function") {
    throw new TypeError("actor renderer requires a logical actor state reader")
  }
  for (const [name, callback] of Object.entries({beforeUpdate, onUpdate, onFrame, shouldRunFrame})) {
    if (callback !== undefined && typeof callback !== "function") throw new TypeError(`${name} must be a function`)
  }
  if (onBindingUpdate !== undefined && typeof onBindingUpdate !== "function") {
    throw new TypeError("onBindingUpdate must be a function")
  }

  let destroyed = false
  let frameHandle = null
  const activeActors = new Set()
  let elementsByActor = new Map()
  let compositionsByActor = new Map()
  let mutationObserver = null

  function viewOwner(element) {
    return element?.closest?.("[data-phx-session], [data-phx-main]") ?? null
  }

  function boundElements() {
    const selector = "[data-lush-actor], [data-lush-bindings], [data-lush-compositions]"
    const elements = root.matches?.("[data-lush-actor]") || root.matches?.("[data-lush-compositions]") ? [root] : []
    elements.push(...root.querySelectorAll(selector))
    return [...new Set(elements)]
  }

  function elementsFor(actor) {
    return [...(elementsByActor.get(actor) || [])].filter(([element]) =>
      element?.isConnected !== false && (!root.contains || root.contains(element)))
  }

  function rebuildRegistry() {
    elementsByActor = new Map()
    compositionsByActor = new Map()
    const rootOwner = viewOwner(root)
    const entries = boundElements().map(element => ({
      element,
      actor: element.getAttribute("data-lush-actor"),
      serial: element.getAttribute("data-lush-serial"),
      bindings: parseBindings(element),
      compositions: parseCompositions(element),
    }))
    for (const entry of entries) {
      const {element, actor, bindings = {}, compositions = {}} = entry || {}
      if (!element || element.isConnected === false || (root.contains && !root.contains(element)) ||
          viewOwner(element) !== rootOwner) continue
      if (typeof actor === "string" && actor) {
        if (!elementsByActor.has(actor)) elementsByActor.set(actor, new Map())
        elementsByActor.get(actor).set(element, {bindings, serial: entry.serial})
      }
      for (const [target, parts] of Object.entries(compositions)) {
        if (!Array.isArray(parts)) continue
        const dependencies = parts.filter(part => part && typeof part === "object" && part.actor)
        const composed = {element, target, parts, dependencies}
        for (const dependencyActor of new Set(dependencies.map(({actor}) => actor))) {
          if (!elementsByActor.has(dependencyActor)) elementsByActor.set(dependencyActor, new Map())
          if (!elementsByActor.get(dependencyActor).has(element)) elementsByActor.get(dependencyActor).set(element, {bindings: {}, serial: entry.serial})
          if (!compositionsByActor.has(dependencyActor)) compositionsByActor.set(dependencyActor, new Set())
          compositionsByActor.get(dependencyActor).add(composed)
        }
      }
    }
  }

  function renderComposed(entry, nowMs) {
    let moving = false
    let hasState = false
    let complete = true
    const rendered = entry.parts.map(part => {
      if (typeof part === "string") return part
      if (part && Object.hasOwn(part, "value")) return String(part.value)
      if (part && typeof part.actor === "string" && typeof part.attribute === "string") {
        if (!part.serial || getActorSerial(part.actor) !== part.serial) {
          complete = false
          return ""
        }
        const state = getActorState(part.actor, nowMs)
        const value = state?.values?.[part.attribute]
        if (!Number.isFinite(value)) {
          complete = false
          return ""
        }
        hasState = true
        if (state.changeRates?.[part.attribute] || state.courseActive === true || state.correctionActive === true) moving = true
        return String(value)
      }
      return ""
    }).join("")
    if (!hasState || !complete || entry.element.getAttribute(entry.target) === null) return moving
    const current = entry.element.getAttribute(entry.target)
    const currentString = current && typeof current === "object" &&
      ["x", "y", "z"].every(axis => Number.isFinite(current[axis]))
      ? [current.x, current.y, current.z].join(" ")
      : String(current)
    if (currentString !== rendered) {
      const update = {element: entry.element, actor: null, attribute: null,
        binding: entry.target, dependencies: entry.dependencies, value: rendered}
      if (beforeUpdate?.(update) !== false) {
        entry.element.setAttribute(entry.target, rendered)
        onUpdate?.(update)
        onBindingUpdate?.(update)
      }
    }
    return moving
  }

  function renderActor(actor, nowMs) {
    const elements = elementsFor(actor)
    const compositions = compositionsByActor.get(actor) || []
    if (elements.length === 0 && compositions.size === 0) return false
    const state = getActorState(actor, nowMs)
    if (!state) return false

    let movingBinding = false
    let hasMappedBinding = false

    for (const [element, {bindings, serial}] of elements) {
      if (!serial || getActorSerial(actor) !== serial) continue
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

    for (const entry of compositions) {
      if (renderComposed(entry, nowMs)) movingBinding = true
      hasMappedBinding = true
    }

    return movingBinding || (hasMappedBinding && (state.courseActive === true || state.correctionActive === true))
  }

  function schedule() {
    if (!destroyed && frameHandle === null && (activeActors.size > 0 || shouldRunFrame?.()) &&
        typeof globalThis.requestAnimationFrame === "function") {
      frameHandle = globalThis.requestAnimationFrame(renderFrame)
    }
  }

  function renderFrame(nowMs) {
    frameHandle = null
    if (destroyed) return
    onFrame?.(nowMs)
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
    rebuildRegistry()
    const actors = new Set([...activeActors, ...elementsByActor.keys(), ...compositionsByActor.keys()])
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
    mutationObserver?.disconnect()
    mutationObserver = null
    activeActors.clear()
  }

  rebuildRegistry()
  const MutationObserverImpl = root.ownerDocument?.defaultView?.MutationObserver ?? globalThis.MutationObserver
  if (typeof MutationObserverImpl === "function" && Number.isInteger(root?.nodeType)) {
    mutationObserver = new MutationObserverImpl(() => refresh())
    mutationObserver.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-lush-actor", "data-lush-serial", "data-lush-bindings", "data-lush-compositions"],
    })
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

export function parseCompositions(element) {
  const raw = element?.getAttribute?.("data-lush-compositions")
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([target, parts]) =>
      typeof target === "string" && target.length > 0 && Array.isArray(parts) &&
      parts.every(part => typeof part === "string" ||
        (part && typeof part === "object" && !Array.isArray(part) &&
         (Object.hasOwn(part, "value") || (typeof part.actor === "string" && typeof part.attribute === "string")))),
    ))
  } catch (_error) { return {} }
}

/** Preserve actor-rendered attributes across a matching LiveView patch. */
export function preserveActorAttributes(from, to) {
  if (!from?.isConnected || typeof to?.getAttribute !== "function" ||
      from.tagName !== to.tagName || (from.id && to.id && from.id !== to.id)) return false

  const actor = from.getAttribute?.("data-lush-actor")
  const hasMatchingActor = actor && to.getAttribute("data-lush-actor") === actor &&
    Boolean(from.getAttribute("data-lush-serial")) &&
    from.getAttribute("data-lush-serial") === to.getAttribute("data-lush-serial")
  const currentCompositions = parseCompositions(from)
  const nextCompositions = parseCompositions(to)
  const hasMatchingCompositions = ((!actor && !to.getAttribute("data-lush-actor")) || hasMatchingActor) &&
    Object.keys(currentCompositions).length > 0 &&
    Object.values(currentCompositions).every(parts => parts.every(part =>
      !part || typeof part !== "object" || !Object.hasOwn(part, "actor") ||
      (typeof part.serial === "string" && part.serial.length > 0))) &&
    JSON.stringify(currentCompositions) === JSON.stringify(nextCompositions)
  if (!hasMatchingActor && !hasMatchingCompositions) return false

  const currentBindings = hasMatchingActor ? parseBindings(from) : {}
  const nextBindings = hasMatchingActor ? parseBindings(to) : {}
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

  if (hasMatchingCompositions) {
    for (const target of Object.keys(nextCompositions)) {
      const current = from.getAttribute(target)
      if (current !== null && to.getAttribute(target) !== null) {
        to.setAttribute(target, current)
        preserved = true
      }
    }
  }

  return preserved
}
