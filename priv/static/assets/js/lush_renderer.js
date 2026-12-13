import {createMovement} from "./lush_movement.js"
import {parseBindings} from "./lush_actor_renderer.js"
export {estimateServerClockOffset, extrapolateVectorPx} from "./lush_movement.js"

const activeElements = new Map()
const elementStates = new WeakMap()
let frameHandle = null
const actionCourseElements = new Set()
const serverClockOffsets = new WeakMap()
let fallbackServerClockOffset = null

function clockScopeFor(element) {
  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.__lushClockScope) return ancestor.__lushClockScope
  }
  return null
}

function serverClockOffsetFor(element) {
  const scope = clockScopeFor(element)
  return scope ? serverClockOffsets.get(scope) ?? null : fallbackServerClockOffset
}

/** Update the server-minus-client monotonic clock estimate for a hook scope. */
export function setServerClockOffset(offsetMs, scope = null) {
  if (offsetMs !== null && !Number.isFinite(offsetMs)) return false
  if (scope) {
    if (offsetMs === null) serverClockOffsets.delete(scope)
    else serverClockOffsets.set(scope, offsetMs)
  } else {
    fallbackServerClockOffset = offsetMs
  }

  for (const [element, state] of activeElements) {
    if (clockScopeFor(element) !== scope || (!state.actionCourse && (!state.timestamped || !state.clientResponsive))) continue
    state.setClockOffset(offsetMs, performance.now())
    schedule(element, state)
  }
  for (const element of actionCourseElements) {
    if (element.isConnected === false) {
      actionCourseElements.delete(element)
      continue
    }
    if (clockScopeFor(element) === scope) {
      const state = elementStates.get(element)
      state.setClockOffset(offsetMs, performance.now())
      schedule(element, state)
    }
  }
  return true
}

function parseNumbers(value) {
  if (typeof value !== "string") return null
  const parts = value.trim().split(/[\s,]+/)
  if (parts.length === 0 || parts.some(part => part === "")) return null
  const numbers = parts.map(Number)
  return numbers.every(Number.isFinite) ? numbers : null
}

function formatNumbers(numbers, original) {
  const separator = original.includes(",") ? ", " : " "
  return numbers.map(value => Number(value.toFixed(5))).join(separator)
}

function attributeList(element, name) {
  return new Set((element.getAttribute(name) || "").trim().split(/\s+/).filter(Boolean))
}

function declarations(element) {
  const attributes = new Set([
    ...attributeList(element, "lush-interpolate"),
    ...attributeList(element, "lush-reconcile"),
    ...attributeList(element, "lush-extrapolate"),
  ])
  return attributes
}

function numericOption(element, name, fallback) {
  const value = Number(element.getAttribute(name) || fallback)
  return Number.isFinite(value) ? Math.max(0, value) : fallback
}

function scalarBounds(element, attribute) {
  for (const declaration of (element.getAttribute("lush-bounds") || "").trim().split(/\s+/)) {
    const [name, minimum, maximum] = declaration.split(":")
    if (name !== attribute || minimum === undefined || maximum === undefined) continue

    const minimumPx = Number(minimum)
    const maximumPx = Number(maximum)
    if (Number.isFinite(minimumPx) && Number.isFinite(maximumPx) && maximumPx >= minimumPx) {
      return {minimumPx, maximumPx}
    }
  }
  return null
}

function options(element, scope = element) {
  const attributes = declarations(element)
  const extrapolate = attributeList(element, "lush-extrapolate")
  const axes = [...extrapolate].slice(0, 2)
  const velocities = [...attributeList(element, "lush-extrapolate-with")]
  const bounds = new Map()
  for (const key of attributes) {
    const pair = scalarBounds(element, key)
    if (pair) bounds.set(key, [pair.minimumPx, pair.maximumPx])
  }
  return {
    attributes, axes, extrapolate, bounds,
    velocityAttributes: new Map([...extrapolate].flatMap((key, i) => velocities[i] ? [[key, velocities[i]]] : [])),
    reconcile: attributeList(element, "lush-reconcile"),
    policy: element.getAttribute("lush-reconcile-policy"),
    clockOffsetMs: serverClockOffsetFor(scope),
    bufferMs: numericOption(element, "lush-buffer"),
    maxExtrapolationMs: numericOption(element, "lush-max-extrapolation"),
    correctionDurationMs: numericOption(element, "lush-reconcile-duration"),
    previewLimitMs: numericOption(element, "lush-reconcile-preview-limit"),
    snapWindowMs: numericOption(element, "lush-reconcile-snap-window-ms"),
    snapThreshold: numericOption(element, "lush-reconcile-snap-threshold"),
    baseSpeed: numericOption(element, "lush-base-speed"),
  }
}

function ensureState(element) {
  let state = elementStates.get(element)
  if (!state) {
    const config = options(element)
    const position = config.axes.map(key => parseNumbers(element.getAttribute(key)))
    const velocity = config.axes.map(key => Number(element.getAttribute(config.velocityAttributes.get(key))))
    state = createMovement({
      ...config,
      position: position.length === 2 && position.every(v => v?.length === 1) ? position.flat() : null,
      velocity,
    })
    elementStates.set(element, state)
  }
  return state
}

/** Register or clear an absolute-time movement course on a target element. */
export function registerActionCourse(element, course, fallbackOffset = 0) {
  if (!element || typeof element.getAttribute !== "function") return false
  const state = ensureState(element)
  if (course === null) {
    if (!state.actionCourse) return false
    state.setCourse(null)
    actionCourseElements.delete(element)
    schedule(element, state)
    return true
  }
  if (!course || typeof course.id !== "string" || !Array.isArray(course.attributes) ||
      course.attributes.length !== 2 || !Array.isArray(course.actions) ||
      !Number.isFinite(course.startedAt) || !Number.isFinite(fallbackOffset)) return false

  state.clockOffsetMs = serverClockOffsetFor(element)
  state.register(course, performance.now(), fallbackOffset)
  actionCourseElements.add(element)
  schedule(element, state)
  return true
}

function renderFrame(now) {
  frameHandle = null
  let needsAnotherFrame = false

  for (const [element, state] of activeElements) {
    if (!element.isConnected) {
      activeElements.delete(element)
      actionCourseElements.delete(element)
      continue
    }

    const {values, active} = state.frame(now)
    for (const [key, value] of values) {
      const current = element.getAttribute(key)
      if (current === null) continue
      const rendered = formatNumbers(value, current)
      if (current !== rendered) element.setAttribute(key, rendered)
    }
    if (active) needsAnotherFrame = true
    else activeElements.delete(element)
  }

  if (needsAnotherFrame) frameHandle = requestAnimationFrame(renderFrame)
}

function schedule(element, state) {
  activeElements.set(element, state)
  if (frameHandle === null) frameHandle = requestAnimationFrame(renderFrame)
}

/** Preserve LiveView's authoritative cache while presenting selected attributes locally. */
export function preserveAnimationAttributes(from, to, now = performance.now()) {
  // Some patch paths pass detached source nodes; they cannot own presentation state.
  if (!from?.isConnected || !to?.getAttribute || from.tagName !== to.tagName ||
      (from.id && to.id && from.id !== to.id)) return

  preserveActorBindingAttributes(from, to)

  const attributes = declarations(to)
  if (attributes.size === 0) {
    activeElements.delete(from)
    actionCourseElements.delete(from)
    elementStates.delete(from)
    return
  }

  const state = ensureState(from)
  state.configure(options(to, from))
  const rawTimestamp = to.getAttribute("data-lush-timestamp")
  const timestamp = rawTimestamp === null ? NaN : Number(rawTimestamp)
  const requestId = to.getAttribute("data-lush-action-id")
  if (!(timestamp < state.timestamp) && state.handoff(requestId, !!to.getAttribute("data-lush-action-course"))) {
    if (typeof from.dispatchEvent === "function" && typeof CustomEvent === "function") {
      from.dispatchEvent(new CustomEvent("lush:action:handoff", {
        bubbles: true,
        detail: {id: requestId},
      }))
    }
  }
  for (const key of state.tracks.keys()) {
    if (!attributes.has(key) || to.getAttribute(key) === null) state.tracks.delete(key)
  }
  if (Number.isFinite(timestamp)) {
    const values = new Map()
    for (const attribute of attributes) {
      const raw = to.getAttribute(attribute)
      const parsed = parseNumbers(raw)
      if (raw !== null && parsed) {
        values.set(attribute, parsed)
      }
    }
    for (const velocityAttribute of new Set(state.velocityAttributes.values())) {
      const rawVelocity = to.getAttribute(velocityAttribute)
      const parsedVelocity = parseNumbers(rawVelocity)
      if (parsedVelocity) values.set(velocityAttribute, parsedVelocity)
    }

    if (state.snapshot(timestamp, values, now)) {
      state.tracks.clear()
      schedule(from, state)
    }

    for (const attribute of attributes) {
      const current = from.getAttribute(attribute)
      if (current !== null && parseNumbers(current)) to.setAttribute(attribute, current)
    }
    return
  }

  state.resetTimeline()

  for (const attribute of attributes) {
    const incoming = to.getAttribute(attribute)
    const current = from.getAttribute(attribute)
    if (incoming === null || current === null) {
      state.tracks.delete(attribute)
      continue
    }

    const incomingNumbers = parseNumbers(incoming)
    const currentNumbers = parseNumbers(current)
    if (!incomingNumbers || !currentNumbers || incomingNumbers.length !== currentNumbers.length) {
      state.tracks.delete(attribute)
      continue
    }

    const duration = numericOption(to, "lush-duration", 150)
    if (state.interpolate(attribute, currentNumbers, incomingNumbers, now, duration)) schedule(from, state)
    if (state.tracks.has(attribute)) to.setAttribute(attribute, current)
  }

  if (!state.tracks.size && !state.actionCourse && !state.linearPreview) activeElements.delete(from)
}

function preserveActorBindingAttributes(from, to) {
  const actor = from.getAttribute("data-lush-actor")
  if (!actor || to.getAttribute("data-lush-actor") !== actor) return
  const oldBindings = parseBindings(from)
  const newBindings = parseBindings(to)
  for (const [actorAttribute, domAttribute] of Object.entries(newBindings)) {
    if (oldBindings[actorAttribute] !== domAttribute) continue
    const current = from.getAttribute(domAttribute)
    if (current !== null && to.getAttribute(domAttribute) !== null) {
      to.setAttribute(domAttribute, current)
    }
  }
}

export function logicalPosition(element, now = performance.now()) {
  return logicalMotion(element, now)?.position ?? null
}

export function logicalMotion(element, now = performance.now()) {
  if (typeof element?.getAttribute !== "function") return null
  return ensureState(element).sample(now)
}

export function logicalBounds(element) {
  if (typeof element?.getAttribute !== "function") return null
  const {axes, bounds} = options(element)
  const pairs = axes.map(key => bounds.get(key) ?? null)
  return pairs.length === 2 && pairs.some(Boolean) ? pairs : null
}

export function previewLinearAction(element, requestId, velocity, now = performance.now(), inputBaseSpeed) {
  if (!element?.getAttribute) return false
  const config = options(element)
  if (config.axes.length !== 2 || config.velocityAttributes.size < 2) return false
  const state = ensureState(element)
  state.configure(config)
  if (!state.preview(requestId, velocity, now, inputBaseSpeed)) return false
  schedule(element, state)
  return true
}

export function resolveLinearActionPreview(element, requestId, accepted = false) {
  const state = elementStates.get(element)
  if (!state?.resolve(requestId, accepted)) return false
  if (!accepted) {
    if (!state.timestamped) {
      const motion = state.sample(performance.now())
      state.axes.forEach((key, i) => element.setAttribute(key, String(motion.position[i])))
    }
    schedule(element, state)
  }
  return true
}
