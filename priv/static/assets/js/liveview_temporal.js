const activeElements = new Map()
const elementStates = new WeakMap()
const MAX_BUFFER_MS = 1000
const MAX_EXTRAPOLATION_MS = 5000
const MAX_CORRECTION_MS = 10_000
const MAX_SAMPLES = 32
let frameHandle = null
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
    if (!state.timestamped || !state.clientResponsive || clockScopeFor(element) !== scope) continue
    const currentOffset = serverClockOffsetFor(element)
    state.offset = currentOffset === null
      ? performance.now() - state.samples[state.samples.length - 1].timestamp
      : -currentOffset
    schedule(element, state)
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

function declarations(element) {
  const attributes = new Set([
    ...attributeList(element, "phx-interpolate"),
    ...attributeList(element, "phx-reconcile"),
    ...attributeList(element, "phx-extrapolate"),
  ])
  return attributes
}

function numericOption(element, name, fallback, maximum) {
  const value = Number(element.getAttribute(name) || fallback)
  return Number.isFinite(value) ? Math.max(0, Math.min(maximum, value)) : fallback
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

// Keep the operation order and wall-crossing rule aligned with
// LushView.TemporalVector.advance_horizontal_px/5.
export function advanceHorizontalPx(positionPx, velocityPxPerSecond, elapsedMs, minimumPx, maximumPx) {
  let position = positionPx
  let velocity = velocityPxPerSecond
  let remaining = Math.max(elapsedMs, 0) / 1000

  while (remaining > 0 && velocity !== 0) {
    if (velocity > 0) {
      const toWall = (maximumPx - position) / velocity
      if (toWall <= remaining) {
        position = maximumPx
        velocity = -velocity
        remaining -= toWall
      } else {
        position += velocity * remaining
        remaining = 0
      }
    } else {
      const toWall = (position - minimumPx) / -velocity
      if (toWall <= remaining) {
        position = minimumPx
        velocity = -velocity
        remaining -= toWall
      } else {
        position += velocity * remaining
        remaining = 0
      }
    }
  }

  return {positionPx: position, velocityPxPerSecond: velocity}
}

function advanceScalarPx(element, attribute, positionPx, velocityPxPerSecond, elapsedMs) {
  const bounds = scalarBounds(element, attribute)
  if (bounds && bounds.maximumPx > bounds.minimumPx) {
    return advanceHorizontalPx(positionPx, velocityPxPerSecond, elapsedMs, bounds.minimumPx, bounds.maximumPx)
  }

  const position = positionPx + velocityPxPerSecond * Math.max(elapsedMs, 0) / 1000
  return {
    positionPx: applyAttributeBounds(element, attribute, [position])[0],
    velocityPxPerSecond,
  }
}

function scalarBounds(element, attribute) {
  for (const declaration of (element.getAttribute("phx-temporal-bounds") || "").trim().split(/\s+/)) {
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
    const bounds = current.length === 1 ? scalarBounds(element, attribute) : null
    if (bounds && bounds.maximumPx > bounds.minimumPx) {
      return [advanceHorizontalPx(current[0], velocity[0], age, bounds.minimumPx, bounds.maximumPx).positionPx]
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

function advanceCoursePrediction(element, prediction, now) {
  const elapsedMs = Math.max(0, now - prediction.lastRenderedAt)
  for (let index = 0; index < prediction.attributes.length; index++) {
    const advanced = advanceScalarPx(
      element,
      prediction.attributes[index],
      prediction.position[index],
      prediction.velocity[index],
      elapsedMs,
    )
    prediction.position[index] = advanced.positionPx
    prediction.velocity[index] = advanced.velocityPxPerSecond
  }
  prediction.lastRenderedAt = now
  return prediction.position
}

function promotePreviewToCourse(element, state, requestId, now) {
  const preview = state.linearPreview
  if (!preview || preview.requestId !== requestId) return

  const elapsedMs = Math.max(0, now - preview.startedAt)
  const position = []
  const velocity = []
  for (let index = 0; index < preview.attributes.length; index++) {
    const advanced = advanceScalarPx(
      element,
      preview.attributes[index],
      preview.origin[index],
      preview.velocity[index],
      elapsedMs,
    )
    position.push(advanced.positionPx)
    velocity.push(advanced.velocityPxPerSecond)
  }

  state.coursePrediction = {
    requestId,
    courseId: requestId,
    attributes: preview.attributes,
    position,
    velocity,
    lastRenderedAt: now,
  }
}

function renderTimeline(element, state, now) {
  if (state.samples.length === 0 || state.offset === null) return false

  const cursor = now - state.offset - state.buffer
  const latestTimestamp = state.samples[state.samples.length - 1].timestamp
  const coursePrediction = state.coursePrediction?.courseId === state.courseId
    ? state.coursePrediction
    : null
  if (coursePrediction) advanceCoursePrediction(element, coursePrediction, now)
  let stopAtServerTime = latestTimestamp + state.buffer

  for (const attribute of state.attributes) {
    const latest = state.samples[state.samples.length - 1].values.get(attribute)
    if (!latest || element.getAttribute(attribute) === null) continue

    const courseIndex = coursePrediction?.attributes.indexOf(attribute) ?? -1
    if (courseIndex >= 0) {
      const value = applyAttributeBounds(element, attribute, [coursePrediction.position[courseIndex]])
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
    advanceCoursePrediction(element, coursePrediction, now)
    for (let index = 0; index < coursePrediction.attributes.length; index++) {
      const attribute = coursePrediction.attributes[index]
      const value = applyAttributeBounds(element, attribute, [coursePrediction.position[index]])
      const current = element.getAttribute(attribute)
      if (current !== null) element.setAttribute(attribute, formatNumbers(value, current))
    }
    return coursePrediction.velocity.some(velocity => velocity !== 0)
  }

  const preview = state.linearPreview
  if (!preview) return false

  const elapsedMs = Math.min(Math.max(0, now - preview.startedAt), preview.limitMs)
  const elapsedSeconds = elapsedMs / 1000
  for (let index = 0; index < preview.attributes.length; index++) {
    const attribute = preview.attributes[index]
    const bounds = scalarBounds(element, attribute)
    const projected = bounds && bounds.maximumPx > bounds.minimumPx
      ? advanceHorizontalPx(
          preview.origin[index],
          preview.velocity[index],
          elapsedMs,
          bounds.minimumPx,
          bounds.maximumPx,
        ).positionPx
      : preview.origin[index] + preview.velocity[index] * elapsedSeconds
    const value = applyAttributeBounds(element, attribute, [projected])[0]
    const current = element.getAttribute(attribute)
    if (current !== null) element.setAttribute(attribute, formatNumbers([value], current))
  }
  return elapsedMs < preview.limitMs
}

function renderFrame(now) {
  frameHandle = null
  let needsAnotherFrame = false

  for (const [element, state] of activeElements) {
    if (!element.isConnected) {
      activeElements.delete(element)
      continue
    }

    const active = state.timestamped
      ? renderTimeline(element, state, now)
      : renderArrivalTracks(element, state, now)
    const previewActive = renderLinearPreview(element, state, now)
    if (active || previewActive) needsAnotherFrame = true
    if (!active && !previewActive) activeElements.delete(element)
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
      attributes: new Set(),
      extrapolate: new Set(),
      corrections: new Map(),
      coursePrediction: null,
      courseId: null,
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
  if (state.samples.length > MAX_SAMPLES) state.samples.splice(0, state.samples.length - MAX_SAMPLES)

  state.timestamped = true
  state.timestamp = timestamp
  const clientResponsive = element.getAttribute("phx-reconcile-mode") === "client-responsive"
  state.clientResponsive = clientResponsive
  const clockOffset = clientResponsive ? serverClockOffsetFor(scopeElement) : null
  state.offset = clientResponsive && clockOffset !== null
    ? -clockOffset
    : state.offset === null || clientResponsive
      ? now - timestamp
      : Math.min(state.offset, now - timestamp)
  state.buffer = numericOption(element, "phx-temporal-buffer", clientResponsive ? 0 : 80, MAX_BUFFER_MS)
  state.maxExtrapolation = numericOption(element, "phx-temporal-max-extrapolation", 100, MAX_EXTRAPOLATION_MS)
  state.correctionDuration = numericOption(element, "phx-reconcile-duration", clientResponsive ? 350 : 150, MAX_CORRECTION_MS)
  const previousSpeed = state.lastSpeedMagnitude
  const currentSpeed = speedFromSnapshot(state, values)
  state.lastSpeedMagnitude = currentSpeed
  const snapWindowMs = numericOption(element, "phx-reconcile-snap-window-ms", 500, MAX_CORRECTION_MS)
  const responsiveThreshold = Math.max(20, Math.max(previousSpeed, currentSpeed) * snapWindowMs / 1000)
  const courseId = element.getAttribute("data-lush-action-id")
  state.correctionThreshold = numericOption(
    element,
    "phx-reconcile-snap-threshold",
    clientResponsive ? responsiveThreshold : 5,
    1_000_000,
  )

  const cursor = now - state.offset - state.buffer
  const activeCoursePrediction = clientResponsive && currentSpeed > 0 &&
    state.coursePrediction?.courseId === courseId
    ? state.coursePrediction
    : null
  if (state.coursePrediction && !activeCoursePrediction) state.coursePrediction = null

  if (activeCoursePrediction) {
    const predictedPosition = advanceCoursePrediction(element, activeCoursePrediction, now)
    const serverPosition = []

    for (const attribute of activeCoursePrediction.attributes) {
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
      activeCoursePrediction.position = serverPosition
      activeCoursePrediction.velocity = activeCoursePrediction.attributes.map((attribute, index) => {
        const velocityAttribute = state.velocityAttributes.get(attribute)
        return values.get(velocityAttribute)?.[0] ?? activeCoursePrediction.velocity[index]
      })
      activeCoursePrediction.lastRenderedAt = now
      state.corrections.clear()
    }

    state.courseId = courseId
    return true
  }

  const corrections = new Map()
  const reconcile = attributeList(element, "phx-reconcile")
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
  state.courseId = courseId
  return true
}

/** Preserve LiveView's authoritative cache while presenting selected attributes locally. */
export function preserveTemporalAttributes(from, to, now = performance.now()) {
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
  if (state.linearPreview && to.getAttribute("data-lush-action-id") === state.linearPreview.requestId) {
    const requestId = state.linearPreview.requestId
    if (to.getAttribute("phx-reconcile-mode") === "client-responsive") {
      promotePreviewToCourse(from, state, requestId, now)
    }
    state.linearPreview = null
    if (typeof from.dispatchEvent === "function" && typeof CustomEvent === "function") {
      from.dispatchEvent(new CustomEvent("lush:action:handoff", {
        bubbles: true,
        detail: {id: requestId},
      }))
    }
  }
  const extrapolate = attributeList(to, "phx-extrapolate")
  const reconcile = attributeList(to, "phx-reconcile")
  const velocityAttributes = [...attributeList(to, "phx-extrapolate-with")]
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

  const rawTimestamp = to.getAttribute("phx-temporal-time")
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
  state.courseId = null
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
      const duration = numericOption(to, "phx-temporal-duration", 150, MAX_CORRECTION_MS)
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

/** Start a temporary linear projection over the target's declared coordinates. */
export function previewLinearAction(element, requestId, velocityPxPerSecond, now = performance.now()) {
  if (!element || typeof requestId !== "string" || !Array.isArray(velocityPxPerSecond) ||
      velocityPxPerSecond.length !== 2 || !velocityPxPerSecond.every(Number.isFinite)) return false

  const positionAttributes = [...attributeList(element, "phx-extrapolate")]
  const velocityAttributes = [...attributeList(element, "phx-extrapolate-with")]
  if (positionAttributes.length < 2 || velocityAttributes.length < 2) return false

  const attributes = positionAttributes.slice(0, 2)
  const origin = attributes.map(attribute => parseNumbers(element.getAttribute(attribute)))
  if (origin.some(value => !value || value.length !== 1)) return false

  const state = ensureState(element)
  const clientResponsive = element.getAttribute("phx-reconcile-mode") === "client-responsive"
  state.linearPreview = {
    requestId,
    attributes,
    origin: origin.map(value => value[0]),
    original: attributes.map(attribute => element.getAttribute(attribute)),
    velocity: [...velocityPxPerSecond],
    startedAt: now,
    limitMs: numericOption(
      element,
      "phx-reconcile-preview-limit",
      clientResponsive ? 1500 : MAX_EXTRAPOLATION_MS,
      MAX_EXTRAPOLATION_MS,
    ),
  }
  schedule(element, state)
  return true
}

/** Complete a preview; accepted actions wait for a temporal snapshot handoff. */
export function resolveLinearActionPreview(element, requestId, accepted = false) {
  const state = elementStates.get(element)
  if (!state || state.linearPreview?.requestId !== requestId) return false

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
