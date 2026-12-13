/** Estimate server-minus-client offset from a ping/reply midpoint. */
export function estimateServerClockOffset(sentAt, receivedAt, serverTime) {
  if (![sentAt, receivedAt, serverTime].every(Number.isFinite) || receivedAt < sentAt) return null
  return serverTime - (sentAt + receivedAt) / 2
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

function advanceScalarPx(state, attribute, positionPx, velocityPxPerSecond, elapsedMs) {
  const position = positionPx + velocityPxPerSecond * Math.max(elapsedMs, 0) / 1000
  const bounds = scalarBounds(state, attribute)
  const boundedPosition = applyAttributeBounds(state, attribute, [position])[0]
  const movingOutwardAtLimit = bounds && (
    (boundedPosition <= bounds.minimumPx && velocityPxPerSecond < 0) ||
    (boundedPosition >= bounds.maximumPx && velocityPxPerSecond > 0)
  )

  return {
    positionPx: boundedPosition,
    velocityPxPerSecond: movingOutwardAtLimit ? 0 : velocityPxPerSecond,
  }
}

function scalarBounds(state, attribute) {
  const pair = state.bounds.get(attribute)
  return pair ? {minimumPx: pair[0], maximumPx: pair[1]} : null
}

function snapshotValue(state, samples, attribute, timestamp, canExtrapolate, maximumExtrapolation, velocityAttribute) {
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
  if (velocityAttribute != null) {
    const velocity = latest.values.get(velocityAttribute)
    if (!velocity || velocity.length !== current.length) return current
    if (current.length === 1) {
      return [advanceScalarPx(state, attribute, current[0], velocity[0], age).positionPx]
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

function applyAttributeBounds(state, attribute, value) {
  const bounds = value.length === 1 ? scalarBounds(state, attribute) : null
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

function evaluateActionCourse(state, course, now, limitMs = Infinity) {
  const elapsedMs = Math.min(Math.max(0, now - course.timestamp), limitMs)
  const axes = course.attributes.map((attribute, index) => advanceScalarPx(
    state, attribute, course.position[index], course.velocity[index], elapsedMs,
  ))
  return {
    position: axes.map(axis => axis.positionPx),
    velocity: axes.map(axis => axis.velocityPxPerSecond),
  }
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

function sampleTimedCourse(state, course, now) {
  if (course.localStart != null) {
    return sampleActionCourse(course, course.startedAt + (now - course.localStart))
  }
  const clockOffset = state.clockOffsetMs
  return sampleActionCourse(course, now + (clockOffset ?? course.fallbackOffset))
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

function addTimestampedSnapshot(state, timestamp, values, presentation, now) {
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
  const isClientResponsive = state.clientResponsive
  const clockOffset = isClientResponsive ? state.clockOffsetMs : null
  state.offset = isClientResponsive && clockOffset !== null
    ? -clockOffset
    : state.offset === null || isClientResponsive
      ? now - timestamp
      : Math.min(state.offset, now - timestamp)
  const previousSpeed = state.lastSpeedMagnitude
  const currentSpeed = speedFromSnapshot(state, values)
  if (currentSpeed > 0 || !isClientResponsive) state.lastSpeedMagnitude = currentSpeed
  const snapWindowMs = state.snapWindowMs
  const fallbackSpeed = Math.max(previousSpeed, currentSpeed)
  const baseSpeed = state.baseSpeed ?? state.inputBaseSpeed ?? fallbackSpeed
  const responsiveThreshold = state.inputBaseSpeed != null || state.baseSpeed != null
    ? baseSpeed * snapWindowMs / 1000
    : Math.max(20, fallbackSpeed * snapWindowMs / 1000)
  state.correctionThreshold = state.snapThreshold ?? (isClientResponsive ? responsiveThreshold : 5)

  const cursor = now - state.offset - state.buffer
  const preview = state.linearPreview
  const tracked = isClientResponsive
    ? preview ?? state.heldPosition ?? state.coursePrediction
    : null

  if (tracked) {
    const predictedPosition = evaluateActionCourse(state, tracked, now, tracked.limitMs).position
    const serverPosition = []

    for (const attribute of tracked.attributes) {
      const next = snapshotValue(
        state,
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

    return true
  }

  const corrections = new Map()
  const reconcile = state.reconcile
  for (const attribute of reconcile) {
    const previousCorrection = state.corrections.get(attribute)
    state.corrections.delete(attribute)
    const current = presentation.get(attribute)
    const next = snapshotValue(
      state,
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
  return true
}

export function parseActionCourse(raw, attributes = ["x", "y"]) {
  try {
    const course = typeof raw === "string" ? JSON.parse(raw) : raw
    if (!course || typeof course.id !== "string" || !course.id ||
        !Number.isFinite(course.started_at) || !Array.isArray(course.origin) ||
        course.origin.length !== 2 || !course.origin.every(Number.isFinite) ||
        typeof course.repeat !== "boolean" || attributes.length !== 2 || !Array.isArray(course.actions) ||
        course.actions.length === 0) return null

    const actions = []
    let position = course.origin
    let durationMs = 0
    for (const action of course.actions) {
      if (action && Array.isArray(action.to) && action.to.length === 2 &&
          action.to.every(Number.isFinite) && Number.isFinite(action.duration_ms) && action.duration_ms > 0) {
        const rampMs = action.ramp_ms === undefined ? 0 : action.ramp_ms
        if (!Number.isFinite(rampMs) || rampMs < 0 || rampMs > action.duration_ms / 2) return null
        actions.push({from: position, to: action.to, durationMs: action.duration_ms, rampMs})
        position = action.to
        durationMs += action.duration_ms
      } else if (action && Number.isFinite(action.pause_ms) && action.pause_ms > 0) {
        actions.push({pauseMs: action.pause_ms, at: position})
        durationMs += action.pause_ms
      } else {
        return null
      }
    }

    if (durationMs <= 0 || (course.repeat && position.some((coordinate, index) => Math.abs(coordinate - course.origin[index]) > 1e-6))) {
      return null
    }
    return {
      id: course.id,
      startedAt: course.started_at,
      repeat: course.repeat,
      origin: [...course.origin],
      actions,
      durationMs,
      attributes,
      raw: typeof raw === "string" ? raw : JSON.stringify(raw),
    }
  } catch (_error) {
    return null
  }
}

/** One independently clocked movement. All timestamps are monotonic milliseconds. */
export function createMovement(options) {
  return new Movement(options)
}

class Movement {
  tracks = new Map()
  samples = []
  corrections = new Map()
  offset = null
  lastSpeedMagnitude = 0
  correctionThreshold = 5
  actionCourse = null
  linearPreview = null
  coursePrediction = null
  heldPosition = null

  constructor({position, velocity = [0, 0], bounds, axes = ["x", "y"], ...options} = {}) {
    this.initial = position ? {position: [...position], velocity: [...velocity]} : null
    this.configure({
      axes, attributes: new Set(axes), extrapolate: new Set(axes), reconcile: new Set(axes),
      velocityAttributes: new Map(axes.map((key, i) => [key, i])),
      bounds: bounds instanceof Map ? bounds : new Map(axes.map((key, i) => [key, bounds?.[i]])), ...options,
    })
  }

  configure(options) {
    this.axes = options.axes
    this.attributes = options.attributes
    this.extrapolate = options.extrapolate
    this.reconcile = options.reconcile
    this.velocityAttributes = options.velocityAttributes
    this.bounds = options.bounds
    this.clientResponsive = options.policy === "client-responsive"
    this.buffer = options.bufferMs ?? (this.clientResponsive ? 0 : 80)
    this.maxExtrapolation = options.maxExtrapolationMs ?? 100
    this.correctionDuration = options.correctionDurationMs ?? (this.clientResponsive ? 350 : 150)
    this.previewLimit = options.previewLimitMs ?? (this.clientResponsive ? 1500 : 5000)
    this.snapWindowMs = options.snapWindowMs ?? 500
    this.snapThreshold = options.snapThreshold
    this.baseSpeed = options.baseSpeed
    this.clockOffsetMs = options.clockOffsetMs ?? null
    for (const key of this.corrections.keys()) {
      if (!this.reconcile.has(key)) this.corrections.delete(key)
    }
  }

  setClockOffset(offset, now) {
    this.clockOffsetMs = offset
    if (this.clientResponsive && this.samples.length) {
      this.offset = offset == null ? now - this.timestamp : -offset
    }
  }

  setCourse(course, now, fallbackOffset = null) {
    if (course == null) {
      this.actionCourse = null
      return true
    }
    const parsed = parseActionCourse(course, this.axes)
    return parsed ? this.register(parsed, now, fallbackOffset ?? parsed.startedAt - now) : false
  }

  register(course, now, fallbackOffset) {
    const current = this.actionCourse
    if (!current || current.raw !== course.raw || current.id !== course.id ||
        current.attributes.join("\0") !== course.attributes.join("\0")) {
      const endpoint = course.actions.reduce((pos, action) => action.to ?? pos, course.origin)
      this.actionCourse = {...course, endpoint, fallbackOffset}
      if (this.previewStart?.id === course.id && this.clientResponsive) {
        this.actionCourse.localStart = this.previewStart.timestamp
      }
      this.previewStart = null
    }
    const active = this.actionCourse
    if (active.localStart != null && !hasPendingStopPreview(this)) {
      const local = sampleTimedCourse(this, active, now)
      const server = sampleActionCourse(active, now + (this.clockOffsetMs ?? fallbackOffset))
      const distance = Math.hypot(...local.position.map((value, i) => value - server.position[i]))
      if (!this.clientResponsive || distance > this.correctionThreshold) active.localStart = null
    }
    return true
  }

  preview(id, velocity, now, baseSpeed) {
    const origin = this.sample(now)?.position
    if (!origin || typeof id !== "string" || !Array.isArray(velocity) ||
        velocity.length !== 2 || !velocity.every(Number.isFinite)) return false
    this.inputBaseSpeed = baseSpeed
    this.linearPreview = {
      ...linearActionCourse(id, this.axes, origin, [...velocity], now),
      limitMs: this.previewLimit,
    }
    return true
  }

  resolve(id, accepted) {
    if (!this.linearPreview || this.linearPreview.id !== id) return false
    if (!accepted) this.linearPreview = null
    return true
  }

  handoff(id, hasCourse) {
    const preview = this.linearPreview
    if (!preview || id !== preview.id) return false
    if (this.clientResponsive) {
      const course = linearActionCourse(id, preview.attributes, preview.position, preview.velocity, preview.timestamp)
      const stopped = hasPendingStopPreview(this)
      this.heldPosition = stopped ? course : null
      this.coursePrediction = stopped || hasCourse ? null : course
      this.previewStart = !stopped && hasCourse ? {id, timestamp: preview.timestamp} : null
    }
    this.linearPreview = null
    return true
  }

  receive({id, position, velocity, timestamp, course}, now) {
    if (!Number.isFinite(timestamp) || timestamp < this.timestamp ||
        ![position, velocity].every(vector => Array.isArray(vector) &&
          vector.length === this.axes.length && vector.every(Number.isFinite))) return false
    const values = new Map()
    this.axes.forEach((key, i) => {
      values.set(key, [position[i]])
      values.set(this.velocityAttributes.get(key), [velocity[i]])
    })
    this.handoff(id, !!course)
    const accepted = this.snapshot(timestamp, values, now)
    if (course !== undefined) this.setCourse(course, now, timestamp - now)
    return accepted
  }

  snapshot(timestamp, values, now) {
    const presentation = this.lastFrame ?? this.frame(now).values
    return addTimestampedSnapshot(this, timestamp, values, presentation, now)
  }

  resetTimeline() {
    this.samples = []
    this.timestamped = false
    this.timestamp = undefined
    this.offset = null
    this.lastFrame = null
    this.corrections.clear()
    this.coursePrediction = null
    this.lastSpeedMagnitude = 0
  }

  interpolate(key, initial, target, now, duration) {
    const previous = this.tracks.get(key)
    if (previous && previous.to.length === target.length &&
        target.every((value, i) => value === previous.to[i])) return false
    const from = this.frame(now).values.get(key) ?? initial
    if (!from || from.length !== target.length) return false
    if (!previous && from.every((value, i) => value === target[i])) return false
    this.tracks.set(key, {from, to: target, startedAt: now, duration: Math.max(1, duration)})
    return true
  }

  // Local input and courses override timeline values for their own axes.
  prediction(now) {
    if (this.actionCourse && !hasPendingStopPreview(this)) {
      return sampleTimedCourse(this, this.actionCourse, now)
    }
    const course = this.linearPreview ?? this.heldPosition ?? this.coursePrediction
    return course ? evaluateActionCourse(this, course, now, course.limitMs) : null
  }

  sample(now) {
    const motion = this.prediction(now)
    if (motion) return {position: [...motion.position], velocity: [...motion.velocity]}
    if (!this.samples.length && !this.initial) return null
    const {values} = this.frame(now)
    const position = this.axes.map(key => values.get(key)?.[0])
    if (position.length !== 2 || !position.every(Number.isFinite)) return null
    const latest = this.samples.at(-1)?.values
    const velocity = this.axes.map((key, i) => advanceScalarPx(this, key, position[i],
      latest?.get(this.velocityAttributes.get(key))?.[0] ?? this.initial?.velocity[i] ?? 0, 0).velocityPxPerSecond)
    return {position, velocity}
  }

  frame(now) {
    const values = new Map()
    const cursor = now - this.offset - this.buffer
    const motion = this.prediction(now)
    const axes = this.actionCourse && !hasPendingStopPreview(this) ? this.actionCourse.attributes : this.axes
    let active = false
    if (this.samples.length) {
      for (const key of this.attributes) {
        if (motion && axes.includes(key)) continue
        const next = snapshotValue(this, this.samples, key, cursor, this.extrapolate.has(key),
          this.maxExtrapolation, this.velocityAttributes.get(key))
        if (next) values.set(key, applyAttributeBounds(this, key, correctionAt(this, key, cursor, next)))
      }
      active = cursor < this.timestamp + (this.extrapolate.size ? this.maxExtrapolation : 0)
      for (const correction of this.corrections.values()) {
        if (cursor < correction.timestamp + correction.duration) active = true
      }
    } else if (this.initial) {
      this.axes.forEach((key, i) => values.set(key, [this.initial.position[i]]))
    }
    for (const [key, track] of this.tracks) {
      const amount = Math.min(1, Math.max(0, (now - track.startedAt) / track.duration))
      values.set(key, interpolateNumbers(track.from, track.to, amount))
      if (amount < 1) active = true
      else {
        const index = this.axes.indexOf(key)
        if (this.initial && index >= 0) this.initial.position[index] = track.to[0]
        this.tracks.delete(key)
      }
    }
    if (motion) {
      axes.forEach((key, i) => values.set(key, applyAttributeBounds(this, key, [motion.position[i]])))
      if (this.actionCourse) active ||= !motion.completed
      else if (this.linearPreview) active ||= hasPendingStopPreview(this) ||
        now - this.linearPreview.timestamp < this.linearPreview.limitMs
      else active ||= motion.velocity.some(value => value !== 0)
    }
    this.lastFrame = values
    return {values, active}
  }
}
