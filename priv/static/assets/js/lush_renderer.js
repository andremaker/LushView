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
    if (state.actionCourse) {
      schedule(element, state)
      continue
    }
    const currentOffset = serverClockOffsetFor(element)
    state.offset = currentOffset === null
      ? performance.now() - state.samples[state.samples.length - 1].timestamp
      : -currentOffset
    schedule(element, state)
  }
  for (const element of actionCourseElements) {
    if (element.isConnected === false) {
      actionCourseElements.delete(element)
      continue
    }
    if (clockScopeFor(element) === scope) schedule(element, elementStates.get(element))
  }
  return true
}

/** Estimate server-minus-client offset from a ping/reply midpoint. */
export function estimateServerClockOffset(sentAt, receivedAt, serverTime) {
  if (![sentAt, receivedAt, serverTime].every(Number.isFinite) || receivedAt < sentAt) return null
  return serverTime - (sentAt + receivedAt) / 2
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

function clientResponsive(element) {
  return element.getAttribute("lush-reconcile-mode") === "client-responsive"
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

function interpolateNumbers(from, to, amount) {
  return to.map((value, index) => from[index] + (value - from[index]) * amount)
}

// Position is in pixels; velocity is pixels per second; elapsed time is ms.
export function extrapolateVectorPx(originPx, velocityPxPerSecond, elapsedMs, maximumMs) {
  if (originPx.length !== velocityPxPerSecond.length) return originPx
  const elapsed = Math.min(Math.max(elapsedMs, 0), maximumMs)
  const elapsedSeconds = elapsed / 1000
  return originPx.map((coordinatePx, index) => coordinatePx + velocityPxPerSecond[index] * elapsedSeconds)
}

function advanceScalarPx(element, attribute, positionPx, velocityPxPerSecond, elapsedMs) {
  const position = positionPx + velocityPxPerSecond * Math.max(elapsedMs, 0) / 1000
  const bounds = scalarBounds(element, attribute)
  const boundedPosition = applyAttributeBounds(element, attribute, [position])[0]
  const movingOutwardAtLimit = bounds && (
    (boundedPosition <= bounds.minimumPx && velocityPxPerSecond < 0) ||
    (boundedPosition >= bounds.maximumPx && velocityPxPerSecond > 0)
  )

  return {
    positionPx: boundedPosition,
    velocityPxPerSecond: movingOutwardAtLimit ? 0 : velocityPxPerSecond,
  }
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

function snapshotValue(element, samples, attribute, timestamp, canExtrapolate, maximumExtrapolation, velocityAttribute) {
  const available = samples.filter(sample => sample.values.has(attribute))
  if (available.length === 0) return null

  if (timestamp <= available[0].timestamp) return available[0].values.get(attribute)

  for (let index = 1; index < available.length; index++) {
    const next = available[index]
    if (timestamp <= next.timestamp) {
      const previous = available[index - 1]
      const fraction = (timestamp - previous.timestamp) / (next.timestamp - previous.timestamp)
      return interpolateNumbers(previous.values.get(attribute), next.values.get(attribute), fraction)
    }
  }

  const latest = available[available.length - 1]
  if (!canExtrapolate) return latest.values.get(attribute)
  const age = Math.min(maximumExtrapolation, Math.max(0, timestamp - latest.timestamp))
  const current = latest.values.get(attribute)
  if (velocityAttribute) {
    const velocity = latest.values.get(velocityAttribute)
    if (!velocity || velocity.length !== current.length) return current
    if (current.length === 1) {
      return [advanceScalarPx(element, attribute, current[0], velocity[0], age).positionPx]
    }
    return extrapolateVectorPx(current, velocity, age, maximumExtrapolation)
  }

  if (available.length < 2 || age === 0) return current
  const previous = available[available.length - 2]
  const interval = latest.timestamp - previous.timestamp
  if (interval <= 0) return current

  const before = previous.values.get(attribute)
  return current.map((value, index) => value + ((value - before[index]) / interval) * age)
}

function correctionAt(state, attribute, timestamp, value) {
  const correction = state.corrections.get(attribute)
  if (!correction || timestamp < correction.timestamp || correction.duration <= 0) return value

  const progress = Math.min(1, (timestamp - correction.timestamp) / correction.duration)
  return value.map((coordinate, index) => coordinate + correction.offset[index] * (1 - progress))
}

function applyAttributeBounds(element, attribute, value) {
  const bounds = value.length === 1 ? scalarBounds(element, attribute) : null
  if (!bounds) return value
  return [Math.max(bounds.minimumPx, Math.min(bounds.maximumPx, value[0]))]
}

// Input identity and motion stay together through preview, handoff and stop.
// The caller chooses the time horizon and owns reconciliation.
function linearActionCourse(id, attributes, position, velocity, timestamp) {
  return {id, attributes, position, velocity, timestamp}
}

function hasPendingStopPreview(state) {
  return state.linearPreview?.velocity.every(value => value === 0) === true
}

function actionCourseOwnsAttribute(state, attribute) {
  return state.actionCourse?.attributes.includes(attribute) && !hasPendingStopPreview(state)
}

function evaluateActionCourse(element, course, now, limitMs = Infinity) {
  const elapsedMs = Math.min(Math.max(0, now - course.timestamp), limitMs)
  const axes = course.attributes.map((attribute, index) => advanceScalarPx(
    element, attribute, course.position[index], course.velocity[index], elapsedMs,
  ))
  return {
    position: axes.map(axis => axis.positionPx),
    velocity: axes.map(axis => axis.velocityPxPerSecond),
  }
}

function advanceActionCoursePrediction(element, course, now) {
  Object.assign(course, evaluateActionCourse(element, course, now), {timestamp: now})
  return course.position
}

function sampleActionCourse(course, serverTime) {
  let elapsed = serverTime - course.startedAt
  if (elapsed <= 0) return {position: course.origin, velocity: [0, 0], completed: false}
  if (course.repeat) elapsed = ((elapsed % course.durationMs) + course.durationMs) % course.durationMs
  else if (elapsed >= course.durationMs) {
    return {position: course.endpoint, velocity: [0, 0], completed: true}
  }

  let cursor = 0
  for (const action of course.actions) {
    const duration = action.durationMs ?? action.pauseMs
    if (elapsed < cursor + duration) {
      if (action.pauseMs !== undefined) return {position: action.at, velocity: [0, 0], completed: false}

      const time = Math.max(0, elapsed - cursor)
      const ramp = action.rampMs
      let amount
      let fractionVelocity
      if (ramp === 0) {
        amount = time / action.durationMs
        fractionVelocity = 1000 / action.durationMs
      } else {
        const area = action.durationMs - ramp
        if (time < ramp) {
          amount = time * time / (2 * ramp * area)
          fractionVelocity = time / (ramp * area) * 1000
        } else if (time <= action.durationMs - ramp) {
          amount = (time - ramp / 2) / area
          fractionVelocity = 1000 / area
        } else {
          const remaining = action.durationMs - time
          amount = 1 - remaining * remaining / (2 * ramp * area)
          fractionVelocity = remaining / (ramp * area) * 1000
        }
      }
      const delta = action.to.map((coordinate, index) => coordinate - action.from[index])
      return {
        position: action.from.map((coordinate, index) => coordinate + delta[index] * amount),
        velocity: delta.map(coordinate => coordinate * fractionVelocity),
        completed: false,
      }
    }
    cursor += duration
  }
  return {position: course.endpoint, velocity: [0, 0], completed: !course.repeat}
}

function renderActionCourse(element, state, now) {
  const course = state.actionCourse
  if (!course) return false
  if (hasPendingStopPreview(state)) return true
  const sample = sampleActionCourseForElement(element, course, now)
  for (let index = 0; index < course.attributes.length; index++) {
    const attribute = course.attributes[index]
    const bounded = applyAttributeBounds(element, attribute, [sample.position[index]])
    const current = element.getAttribute(attribute)
    if (current !== null) element.setAttribute(attribute, formatNumbers(bounded, current))
  }
  return !sample.completed
}

function sampleActionCourseForElement(element, course, now) {
  if (course.localStart != null) {
    return sampleActionCourse(course, course.startedAt + (now - course.localStart))
  }
  const clockOffset = serverClockOffsetFor(element)
  return sampleActionCourse(course, now + (clockOffset ?? course.fallbackOffset))
}

/** Register or clear an absolute-time movement course on a target element. */
export function registerActionCourse(element, course, fallbackOffset = 0) {
  if (!element || typeof element.getAttribute !== "function") return false
  const state = ensureState(element)
  if (course === null) {
    if (!state.actionCourse) return false
    state.actionCourse = null
    actionCourseElements.delete(element)
    schedule(element, state)
    return true
  }
  if (!course || typeof course.id !== "string" || !Array.isArray(course.attributes) ||
      course.attributes.length !== 2 || !Array.isArray(course.actions) ||
      !Number.isFinite(course.startedAt) || !Number.isFinite(fallbackOffset)) return false

  const current = state.actionCourse
  if (!current || current.raw !== course.raw || current.id !== course.id ||
      current.attributes.join("\0") !== course.attributes.join("\0")) {
    const endpoint = course.actions.reduce((position, action) => action.to ?? position, course.origin)
    state.actionCourse = {...course, endpoint, fallbackOffset}
    if (state.previewStart?.id === course.id && clientResponsive(element)) {
      state.actionCourse.localStart = state.previewStart.timestamp
    }
    state.previewStart = null
  }
  // Compare both phases of the same path, including pauses and reversals.
  const active = state.actionCourse
  if (active.localStart != null && !hasPendingStopPreview(state)) {
    const now = performance.now()
    const local = sampleActionCourseForElement(element, active, now)
    const server = sampleActionCourse(active, now + (serverClockOffsetFor(element) ?? fallbackOffset))
    const distance = Math.hypot(...local.position.map((value, i) => value - server.position[i]))
    if (!clientResponsive(element) || distance > state.correctionThreshold) active.localStart = null
  }
  actionCourseElements.add(element)
  schedule(element, state)
  return true
}

function renderTimeline(element, state, now) {
  if (state.samples.length === 0 || state.offset === null) return false

  const cursor = now - state.offset - state.buffer
  const latestTimestamp = state.samples[state.samples.length - 1].timestamp
  const coursePrediction = state.heldPosition ?? state.coursePrediction
  if (!state.heldPosition && coursePrediction) advanceActionCoursePrediction(element, coursePrediction, now)
  let stopAtServerTime = latestTimestamp + state.buffer

  for (const attribute of state.attributes) {
    if (actionCourseOwnsAttribute(state, attribute)) continue
    const latest = state.samples[state.samples.length - 1].values.get(attribute)
    if (!latest || element.getAttribute(attribute) === null) continue

    const actionCourseIndex = coursePrediction?.attributes.indexOf(attribute) ?? -1
    if (actionCourseIndex >= 0) {
      const value = applyAttributeBounds(element, attribute, [coursePrediction.position[actionCourseIndex]])
      const original = element.getAttribute(attribute) || state.formats.get(attribute) || ""
      const rendered = formatNumbers(value, original)
      if (element.getAttribute(attribute) !== rendered) element.setAttribute(attribute, rendered)
      continue
    }

    const extrapolates = state.extrapolate.has(attribute)
    if (extrapolates) stopAtServerTime += 0
    let value = snapshotValue(
      element,
      state.samples,
      attribute,
      cursor,
      extrapolates,
      state.maxExtrapolation,
      state.velocityAttributes.get(attribute),
    )
    if (!value) continue
    value = correctionAt(state, attribute, cursor, value)
    value = applyAttributeBounds(element, attribute, value)
    const original = element.getAttribute(attribute) || state.formats.get(attribute) || ""
    const rendered = formatNumbers(value, original)
    if (element.getAttribute(attribute) !== rendered) element.setAttribute(attribute, rendered)
  }

  if (state.extrapolate.size > 0) stopAtServerTime = latestTimestamp + state.buffer + state.maxExtrapolation
  for (const correction of state.corrections.values()) {
    stopAtServerTime = Math.max(stopAtServerTime, correction.timestamp + correction.duration + state.buffer)
  }
  return now < state.offset + stopAtServerTime
}

function renderArrivalTracks(element, state, now) {
  let active = false
  for (const [attribute, track] of state.tracks) {
    if (actionCourseOwnsAttribute(state, attribute)) continue
    const progress = Math.min(1, Math.max(0, (now - track.startedAt) / track.duration))
    const values = interpolateNumbers(track.from, track.to, progress)
    const rendered = progress === 1 ? track.target : formatNumbers(values, track.format)
    if (element.getAttribute(attribute) !== rendered) element.setAttribute(attribute, rendered)
    if (progress < 1) active = true
    else state.tracks.delete(attribute)
  }
  return active
}

function renderLinearPreview(element, state, now) {
  const coursePrediction = state.linearPreview ? null : state.coursePrediction
  if (coursePrediction) {
    advanceActionCoursePrediction(element, coursePrediction, now)
    for (let index = 0; index < coursePrediction.attributes.length; index++) {
      const attribute = coursePrediction.attributes[index]
      if (actionCourseOwnsAttribute(state, attribute)) continue
      const value = applyAttributeBounds(element, attribute, [coursePrediction.position[index]])
      const current = element.getAttribute(attribute)
      if (current !== null) element.setAttribute(attribute, formatNumbers(value, current))
    }
    return coursePrediction.velocity.some(velocity => velocity !== 0)
  }

  const preview = state.linearPreview
  if (!preview) return false

  const {position} = evaluateActionCourse(element, preview, now, preview.limitMs)
  for (let index = 0; index < preview.attributes.length; index++) {
    const attribute = preview.attributes[index]
    if (actionCourseOwnsAttribute(state, attribute)) continue
    const value = position[index]
    const current = element.getAttribute(attribute)
    if (current !== null) element.setAttribute(attribute, formatNumbers([value], current))
  }
  return hasPendingStopPreview(state) || Math.max(0, now - preview.timestamp) < preview.limitMs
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

    const active = state.timestamped
      ? renderTimeline(element, state, now)
      : renderArrivalTracks(element, state, now)
    const previewActive = renderLinearPreview(element, state, now)
    const actionCourseActive = renderActionCourse(element, state, now)
    if (active || previewActive || actionCourseActive) needsAnotherFrame = true
    if (!active && !previewActive && !actionCourseActive) activeElements.delete(element)
  }

  if (needsAnotherFrame) frameHandle = requestAnimationFrame(renderFrame)
}

function schedule(element, state) {
  activeElements.set(element, state)
  if (frameHandle === null) frameHandle = requestAnimationFrame(renderFrame)
}

function ensureState(element) {
  let state = elementStates.get(element)
  if (!state) {
    state = {
      tracks: new Map(),
      actionCourse: null,
      attributes: new Set(),
      extrapolate: new Set(),
      corrections: new Map(),
      coursePrediction: null,
      actionCourseId: null,
      formats: new Map(),
      samples: [],
      offset: null,
      timestamp: null,
      velocityAttributes: new Map(),
      timestamped: false,
      buffer: 80,
      maxExtrapolation: 100,
      correctionDuration: 150,
      correctionThreshold: 5,
      lastSpeedMagnitude: 0,
      linearPreview: null,
      clientResponsive: false,
    }
    elementStates.set(element, state)
  }
  return state
}

function speedFromSnapshot(state, values) {
  const velocityAttributes = new Set(state.velocityAttributes.values())
  const components = []
  for (const attribute of velocityAttributes) {
    const velocity = values.get(attribute)
    if (velocity) components.push(...velocity)
  }
  return Math.hypot(...components)
}

function addTimestampedSnapshot(state, element, timestamp, values, presentation, now, scopeElement = element) {
  const latest = state.samples[state.samples.length - 1]
  if (latest && timestamp < latest.timestamp) return false
  if (latest && timestamp === latest.timestamp) {
    const unchanged = [...values].every(([attribute, value]) => {
      const prior = latest.values.get(attribute)
      return prior && prior.length === value.length && prior.every((coordinate, index) => coordinate === value[index])
    }) && values.size === latest.values.size
    if (unchanged) return false
  }

  if (latest && timestamp === latest.timestamp) {
    latest.values = values
  } else {
    state.samples.push({timestamp, values})
  }

  state.timestamped = true
  state.timestamp = timestamp
  const isClientResponsive = clientResponsive(element)
  state.clientResponsive = isClientResponsive
  const clockOffset = isClientResponsive ? serverClockOffsetFor(scopeElement) : null
  state.offset = isClientResponsive && clockOffset !== null
    ? -clockOffset
    : state.offset === null || isClientResponsive
      ? now - timestamp
      : Math.min(state.offset, now - timestamp)
  state.buffer = numericOption(element, "lush-buffer", isClientResponsive ? 0 : 80)
  state.maxExtrapolation = numericOption(element, "lush-max-extrapolation", 100)
  state.correctionDuration = numericOption(element, "lush-reconcile-duration", isClientResponsive ? 350 : 150)
  const previousSpeed = state.lastSpeedMagnitude
  const currentSpeed = speedFromSnapshot(state, values)
  if (currentSpeed > 0 || !isClientResponsive) state.lastSpeedMagnitude = currentSpeed
  const snapWindowMs = numericOption(element, "lush-reconcile-snap-window-ms", 500)
  const fallbackSpeed = Math.max(previousSpeed, currentSpeed)
  const baseSpeed = numericOption(element, "lush-base-speed", state.inputBaseSpeed ?? fallbackSpeed)
  const responsiveThreshold = state.inputBaseSpeed != null || element.getAttribute("lush-base-speed") !== null
    ? baseSpeed * snapWindowMs / 1000
    : Math.max(20, fallbackSpeed * snapWindowMs / 1000)
  const actionCourseId = element.getAttribute("data-lush-action-id")
  state.correctionThreshold = numericOption(
    element,
    "lush-reconcile-snap-threshold",
    isClientResponsive ? responsiveThreshold : 5,
  )

  const cursor = now - state.offset - state.buffer
  const preview = state.linearPreview
  const tracked = isClientResponsive
    ? preview ?? state.heldPosition ?? state.coursePrediction
    : null

  if (tracked) {
    const predictedPosition = evaluateActionCourse(element, tracked, now, tracked.limitMs).position
    const serverPosition = []

    for (const attribute of tracked.attributes) {
      const next = snapshotValue(
        element,
        state.samples,
        attribute,
        cursor,
        state.extrapolate.has(attribute),
        state.maxExtrapolation,
        state.velocityAttributes.get(attribute),
      )
      serverPosition.push(next?.[0] ?? predictedPosition[serverPosition.length])
    }

    const divergence = Math.hypot(...predictedPosition.map((value, index) => value - serverPosition[index]))
    if (divergence > state.correctionThreshold) {
      if (tracked === preview) {
        preview.limitMs = Math.max(0, preview.limitMs - Math.max(0, now - preview.timestamp))
      }
      tracked.position = serverPosition
      tracked.timestamp = now
      state.corrections.clear()
    }

    state.actionCourseId = actionCourseId
    return true
  }

  const corrections = new Map()
  const reconcile = attributeList(element, "lush-reconcile")
  for (const attribute of reconcile) {
    const previousCorrection = state.corrections.get(attribute)
    state.corrections.delete(attribute)
    const current = presentation.get(attribute)
    const next = snapshotValue(
      element,
      state.samples,
      attribute,
      cursor,
      state.extrapolate.has(attribute),
      state.maxExtrapolation,
      state.velocityAttributes.get(attribute),
    )
    if (!current || !next || current.length !== next.length) continue

    const offset = current.map((value, index) => value - next[index])
    const magnitude = Math.hypot(...offset)
    if (magnitude > 0 && magnitude <= state.correctionThreshold) {
      const previousDeadline = previousCorrection
        ? previousCorrection.timestamp + previousCorrection.duration
        : null
      const remainingDuration = previousDeadline === null ? 0 : previousDeadline - cursor
      const duration = remainingDuration > 0 ? remainingDuration : state.correctionDuration
      corrections.set(attribute, {timestamp: cursor, duration, offset})
    }
  }

  for (const [attribute, correction] of corrections) state.corrections.set(attribute, correction)
  state.actionCourseId = actionCourseId
  return true
}

/** Preserve LiveView's authoritative cache while presenting selected attributes locally. */
export function preserveAnimationAttributes(from, to, now = performance.now()) {
  // Some patch paths pass detached source nodes; they cannot own presentation state.
  if (!from?.isConnected || !to?.getAttribute || from.tagName !== to.tagName ||
      (from.id && to.id && from.id !== to.id)) return

  const attributes = declarations(to)
  if (attributes.size === 0) {
    activeElements.delete(from)
    elementStates.delete(from)
    return
  }

  const state = ensureState(from)
  if (state.linearPreview && to.getAttribute("data-lush-action-id") === state.linearPreview.id) {
    const requestId = state.linearPreview.id
    if (clientResponsive(to)) {
      const preview = state.linearPreview
      const course = linearActionCourse(preview.id, preview.attributes, preview.position, preview.velocity, preview.timestamp)
      if (preview.velocity.every(value => value === 0)) {
        state.heldPosition = course
        state.coursePrediction = null
      } else if (to.getAttribute("data-lush-action-course")) {
        state.heldPosition = null
        state.coursePrediction = null
        state.previewStart = {id: preview.id, timestamp: preview.timestamp}
      } else {
        state.heldPosition = null
        advanceActionCoursePrediction(from, course, now)
        state.coursePrediction = course
      }
    }
    state.linearPreview = null
    if (typeof from.dispatchEvent === "function" && typeof CustomEvent === "function") {
      from.dispatchEvent(new CustomEvent("lush:action:handoff", {
        bubbles: true,
        detail: {id: requestId},
      }))
    }
  }
  const extrapolate = attributeList(to, "lush-extrapolate")
  const reconcile = attributeList(to, "lush-reconcile")
  const velocityAttributes = [...attributeList(to, "lush-extrapolate-with")]
  for (const attribute of state.attributes) {
    if (!attributes.has(attribute) || to.getAttribute(attribute) === null) {
      state.tracks.delete(attribute)
      state.corrections.delete(attribute)
    }
  }
  for (const attribute of state.corrections.keys()) {
    if (!reconcile.has(attribute)) state.corrections.delete(attribute)
  }
  state.attributes = attributes
  state.extrapolate = extrapolate
  state.velocityAttributes = new Map([...extrapolate].flatMap((attribute, index) => {
    const velocityAttribute = velocityAttributes[index]
    return velocityAttribute ? [[attribute, velocityAttribute]] : []
  }))

  const rawTimestamp = to.getAttribute("data-lush-timestamp")
  const timestamp = rawTimestamp === null ? NaN : Number(rawTimestamp)
  if (Number.isFinite(timestamp)) {
    const values = new Map()
    for (const attribute of attributes) {
      const raw = to.getAttribute(attribute)
      const parsed = parseNumbers(raw)
      if (raw !== null && parsed) {
        values.set(attribute, parsed)
        state.formats.set(attribute, raw)
      }
    }
    for (const velocityAttribute of new Set(state.velocityAttributes.values())) {
      const rawVelocity = to.getAttribute(velocityAttribute)
      const parsedVelocity = parseNumbers(rawVelocity)
      if (parsedVelocity) values.set(velocityAttribute, parsedVelocity)
    }

    const latestTimestamp = state.samples[state.samples.length - 1]?.timestamp
    if (latestTimestamp === undefined || timestamp >= latestTimestamp) {
      if (timestamp !== state.timestamp || state.samples.length === 0 || timestamp === latestTimestamp) {
        const presentation = new Map([...attributes].map(attribute => [attribute, parseNumbers(from.getAttribute(attribute))]))
        const accepted = addTimestampedSnapshot(state, to, timestamp, values, presentation, now, from)
        if (accepted) {
          state.tracks.clear()
          schedule(from, state)
        }
      }
    }

    for (const attribute of attributes) {
      const current = from.getAttribute(attribute)
      if (current !== null && parseNumbers(current)) to.setAttribute(attribute, current)
    }
    return
  }

  state.timestamped = false
  state.samples = []
  state.offset = null
  state.corrections.clear()
  state.coursePrediction = null
  state.actionCourseId = null
  state.lastSpeedMagnitude = 0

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

    let track = state.tracks.get(attribute)
    if (!track) {
      if (incoming === current) continue
      track = {authoritative: current}
      state.tracks.set(attribute, track)
    }

    if (incoming !== track.authoritative) {
      const duration = numericOption(to, "lush-duration", 150)
      track.from = currentNumbers
      track.to = incomingNumbers
      track.format = current || incoming
      track.startedAt = now
      track.duration = Math.max(1, duration)
      track.target = incoming
      track.authoritative = incoming
      schedule(from, state)
    }
    to.setAttribute(attribute, current)
  }

  if (state.tracks.size === 0) activeElements.delete(from)
}

/** Read the client's logical position, independently of the rendered attribute value. */
export function logicalPosition(element, now = performance.now()) {
  if (typeof element?.getAttribute !== "function") return null
  const state = elementStates.get(element)
  if (state?.actionCourse && !hasPendingStopPreview(state)) {
    return sampleActionCourseForElement(element, state.actionCourse, now).position
  }
  if (!state) {
    const attributes = [...attributeList(element, "lush-extrapolate")].slice(0, 2)
    const values = attributes.map(attribute => parseNumbers(element.getAttribute(attribute)))
    return values.length === 2 && values.every(value => value?.length === 1)
      ? values.map(value => value[0])
      : null
  }

  const course = state.linearPreview ?? state.coursePrediction
  if (course?.attributes.length === 2) {
    return evaluateActionCourse(element, course, now, course.limitMs).position
  }

  if (state.heldPosition) return [...state.heldPosition.position]

  const attributes = [...attributeList(element, "lush-extrapolate")].slice(0, 2)
  const values = attributes.map(attribute => parseNumbers(element.getAttribute(attribute)))
  return values.length === 2 && values.every(value => value?.length === 1)
    ? values.map(value => value[0])
    : null
}

/** Read the logical position and its effective velocity after declared bounds. */
export function logicalMotion(element, now = performance.now()) {
  if (typeof element?.getAttribute !== "function") return null
  const state = elementStates.get(element)
  if (state?.actionCourse && !hasPendingStopPreview(state)) {
    const {position, velocity} = sampleActionCourseForElement(element, state.actionCourse, now)
    return {position, velocity}
  }
  const course = state?.linearPreview ?? state?.coursePrediction
  if (course?.attributes.length === 2) return evaluateActionCourse(element, course, now, course.limitMs)

  const position = logicalPosition(element, now)
  if (!position) return null
  if (state?.heldPosition) return {position, velocity: [0, 0]}
  const velocityAttributes = [...attributeList(element, "lush-extrapolate-with")].slice(0, 2)
  const velocity = velocityAttributes.map(attribute => Number(element.getAttribute(attribute)))
  return velocity.length === 2 && velocity.every(Number.isFinite) ? {position, velocity} : null
}

/** Read coordinate limits in the order declared by `lush-extrapolate`. */
export function logicalBounds(element) {
  if (typeof element?.getAttribute !== "function") return null
  const attributes = [...attributeList(element, "lush-extrapolate")].slice(0, 2)
  if (attributes.length !== 2) return null
  const declarations = new Map()
  for (const declaration of (element.getAttribute("lush-bounds") || "").trim().split(/\s+/)) {
    const [attribute, minimum, maximum] = declaration.split(":")
    const low = Number(minimum)
    const high = Number(maximum)
    if (attribute && minimum !== undefined && maximum !== undefined &&
        Number.isFinite(low) && Number.isFinite(high) && high >= low) {
      declarations.set(attribute, [low, high])
    }
  }
  const bounds = attributes.map(attribute => declarations.get(attribute) || null)
  return bounds.some(bound => bound !== null) ? bounds : null
}

/** Start a temporary linear projection over the target's declared coordinates. */
export function previewLinearAction(element, requestId, velocityPxPerSecond, now = performance.now(), inputBaseSpeed) {
  if (!element || typeof requestId !== "string" || !Array.isArray(velocityPxPerSecond) ||
      velocityPxPerSecond.length !== 2 || !velocityPxPerSecond.every(Number.isFinite)) return false

  const positionAttributes = [...attributeList(element, "lush-extrapolate")]
  const velocityAttributes = [...attributeList(element, "lush-extrapolate-with")]
  if (positionAttributes.length < 2 || velocityAttributes.length < 2) return false

  const attributes = positionAttributes.slice(0, 2)
  const state = ensureState(element)
  const origin = state.actionCourse
    ? sampleActionCourseForElement(element, state.actionCourse, now).position.map(value => [value])
    : attributes.map(attribute => parseNumbers(element.getAttribute(attribute)))
  if (origin.some(value => !value || value.length !== 1)) return false

  const isClientResponsive = clientResponsive(element)
  state.inputBaseSpeed = inputBaseSpeed
  state.linearPreview = {
    ...linearActionCourse(requestId, attributes, origin.map(value => value[0]), [...velocityPxPerSecond], now),
    original: attributes.map(attribute => element.getAttribute(attribute)),
    limitMs: numericOption(
      element,
      "lush-reconcile-preview-limit",
      isClientResponsive ? 1500 : 5000,
    ),
  }
  schedule(element, state)
  return true
}

/** Complete a preview; accepted actions wait for a animation snapshot handoff. */
export function resolveLinearActionPreview(element, requestId, accepted = false) {
  const state = elementStates.get(element)
  if (!state || state.linearPreview?.id !== requestId) return false

  if (accepted) return true

  if (!state.timestamped) {
    state.linearPreview.attributes.forEach((attribute, index) => {
      const original = state.linearPreview.original[index]
      if (original !== null) element.setAttribute(attribute, original)
    })
  }
  state.linearPreview = null
  schedule(element, state)
  return true
}
