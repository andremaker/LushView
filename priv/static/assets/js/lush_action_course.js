const factorCategories = {
  add: "amount",
  target: "amount",
  rate: "rate",
  base_rate: "rate",
  milliseconds: "time",
}

/** Build a browser cursor from the JSON-ready map returned by ActionCourse. */
export function startActionCourse(definition, {baseRates = {}, boundaries = {}} = {}) {
  const course = normalizeCourse(definition)
  const baseRateValues = finiteRecord(baseRates, "baseRates")
  const boundaryValues = normalizeBoundaries(boundaries)

  assertKnownAttributes(baseRateValues, course.origin, "baseRates")
  assertKnownAttributes(boundaryValues, course.origin, "boundaries")

  for (const step of course.steps) {
    for (const action of step.actions) {
      for (const attribute of action.attributes) {
        if (!Object.hasOwn(course.origin, attribute)) {
          throw new TypeError(`action references unknown attribute ${JSON.stringify(attribute)}`)
        }
        if (Object.hasOwn(action.factors, "base_rate") &&
            (!Number.isFinite(baseRateValues[attribute]) || baseRateValues[attribute] <= 0)) {
          throw new TypeError(`baseRates.${attribute} must be positive and finite`)
        }
      }
      validateStaticActionFactors(action, baseRateValues)
    }
  }

  for (const action of course.steps[0].actions) {
    resolveAction(action, course.origin, baseRateValues, boundaryValues, course.boundaryPolicies)
  }

  return {
    definition: course,
    baseRates: baseRateValues,
    boundaries: boundaryValues,
    boundaryPolicies: course.boundaryPolicies,
    progress: {
      elapsedMs: 0,
      stepIndex: 0,
      stepElapsedMs: 0,
      resolvedActions: null,
      cycle: 0,
      zeroDurationSteps: 0,
      completed: false,
      invalidReason: null,
    },
  }
}

function validateStaticActionFactors(action, baseRates) {
  const factors = action.factors
  const amountKey = Object.hasOwn(factors, "add") ? "add" :
    Object.hasOwn(factors, "target") ? "target" : null
  const rateKey = Object.hasOwn(factors, "rate") ? "rate" :
    Object.hasOwn(factors, "base_rate") ? "base_rate" : null

  if (amountKey && rateKey) {
    for (let index = 0; index < action.attributes.length; index += 1) {
      const rate = rateKey === "rate" ? factorComponent(factors.rate, index) :
        baseRates[action.attributes[index]] * factorComponent(factors.base_rate, index)
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new RangeError("rate magnitude must be positive and finite")
      }
    }
  }
}

/** Advance the cursor by elapsed milliseconds while using current logical values. */
export function advanceActionCourse(cursor, currentValues, elapsedMs) {
  if (!cursor || typeof cursor !== "object" || !cursor.definition || !cursor.progress) {
    throw new TypeError("cursor must be created by startActionCourse")
  }
  const values = finiteRecord(currentValues, "values")
  assertSameAttributes(cursor.definition.origin, values, "values")
  if (!Number.isFinite(elapsedMs)) throw new TypeError("elapsedMs must be finite")

  const deltaMs = Math.max(elapsedMs, 0)
  let progress = {...cursor.progress, elapsedMs: cursor.progress.elapsedMs + deltaMs}
  let remainingMs = deltaMs
  let nextValues = values

  while (true) {
    if (progress.completed) {
      return result(cursor, progress, nextValues, zeroRates(nextValues))
    }

    if (progress.resolvedActions === null) {
      const step = cursor.definition.steps[progress.stepIndex]
      let resolvedActions
      try {
        resolvedActions = step.actions.flatMap(action =>
          resolveAction(action, nextValues, cursor.baseRates, cursor.boundaries, cursor.boundaryPolicies),
        )
      } catch (error) {
        if (!(error instanceof RangeError)) throw error
        progress = {...progress, completed: true, invalidReason: error.message}
        return result(cursor, progress, nextValues, zeroRates(nextValues))
      }
      progress = {...progress, resolvedActions}

      const zeroAmountRateActions = resolvedActions.filter(action => action.zeroAmountRate)
      const zeroAmountRateGroups = [...new Set(zeroAmountRateActions.map(action => action.group))]
        .filter(group => resolvedActions
          .filter(action => action.group === group)
          .every(action => action.zeroAmountRate))
      if (zeroAmountRateGroups.length > 0) {
        if (zeroAmountRateGroups.some(group => resolvedActions
          .some(action => action.group === group && action.onZero === "end_course"))) {
          progress = {...progress, completed: true}
          return result(cursor, progress, nextValues, zeroRates(nextValues))
        }

        progress = {...progress, zeroDurationSteps: progress.zeroDurationSteps + 1}
        const next = finishStep(cursor.definition, progress, nextValues, remainingMs)
        progress = next.progress
        nextValues = next.values
        remainingMs = next.remainingMs
        if (next.completed) return result(cursor, progress, nextValues, zeroRates(nextValues))
        continue
      }

      const duration = stepDuration(step, resolvedActions)

      if (duration === 0) {
        progress = {...progress, zeroDurationSteps: progress.zeroDurationSteps + 1}
        const next = finishStep(cursor.definition, progress, nextValues, remainingMs)
        progress = next.progress
        nextValues = next.values
        remainingMs = next.remainingMs
        if (next.completed) return result(cursor, progress, nextValues, zeroRates(nextValues))
        continue
      }
    }

    const step = cursor.definition.steps[progress.stepIndex]
    const duration = stepDuration(step, progress.resolvedActions)
    const availableMs = duration - progress.stepElapsedMs
    const elapsed = Math.min(remainingMs, availableMs)
    const nextElapsed = progress.stepElapsedMs + elapsed
    const advanced = advanceResolvedActions(
      progress.resolvedActions,
      nextValues,
      progress.stepElapsedMs,
      nextElapsed,
      cursor.boundaries,
    )
    nextValues = advanced.values
    progress = {...progress, stepElapsedMs: nextElapsed, zeroDurationSteps: 0}

    if (nextElapsed >= duration) {
      const next = finishStep(cursor.definition, progress, nextValues, remainingMs - elapsed)
      progress = next.progress
      nextValues = next.values
      remainingMs = next.remainingMs
      if (next.completed) return result(cursor, progress, nextValues, zeroRates(nextValues))
      continue
    }

    return result(cursor, progress, nextValues, advanced.changeRates)
  }
}

/** Return the course's comparable cycle, step, and remaining-step progress. */
export function courseProgress(cursor) {
  if (!cursor || typeof cursor !== "object" || !cursor.definition || !cursor.progress) return null
  const {cycle, stepIndex, stepElapsedMs, resolvedActions} = cursor.progress
  const step = cursor.definition.steps[stepIndex]
  if (!step || !Array.isArray(resolvedActions)) return null
  const durationMs = stepDuration(step, resolvedActions)
  if (!Number.isFinite(stepElapsedMs) || stepElapsedMs < 0) return null
  return {
    cycle,
    step_index: stepIndex,
    remaining_ms: Math.max(durationMs - stepElapsedMs, 0),
  }
}

function result(cursor, progress, values, changeRates) {
  const sample = {
    values,
    changeRates,
    completed: progress.completed,
    cursor: {...cursor, progress},
  }
  if (progress.invalidReason !== null) sample.invalidReason = progress.invalidReason
  return sample
}

function finishStep(course, progress, values, remainingMs) {
  const nextStepIndex = progress.stepIndex + 1

  if (nextStepIndex < course.steps.length) {
    return {
      values,
      remainingMs,
      completed: false,
      progress: resetStep(progress, nextStepIndex),
    }
  }

  if (!course.repeat || progress.zeroDurationSteps >= course.steps.length) {
    return {
      values,
      remainingMs,
      completed: true,
      progress: {...progress, completed: true},
    }
  }

  return {
    values,
    remainingMs,
    completed: false,
    progress: {...resetStep(progress, 0), cycle: progress.cycle + 1},
  }
}

function resetStep(progress, stepIndex) {
  return {...progress, stepIndex, stepElapsedMs: 0, resolvedActions: null}
}

function normalizeCourse(definition) {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new TypeError("course must be a map")
  }
  if (typeof definition.id !== "string" || definition.id.length === 0 || definition.id.length > 128) {
    throw new TypeError("course.id must be a nonempty string up to 128 characters")
  }
  if (!Number.isFinite(definition.started_at)) throw new TypeError("course.started_at must be finite")
  if (typeof definition.repeat !== "boolean") throw new TypeError("course.repeat must be a boolean")
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) {
    throw new TypeError("course.steps must be a nonempty list")
  }

  const origin = finiteRecord(definition.origin, "course.origin")
  const boundaryPolicies = boundaryPolicyRecord(definition.boundary_policies ?? {}, origin)
  const steps = definition.steps.map((step, index) => normalizeStep(step, index))
  return {
    id: definition.id,
    startedAt: definition.started_at,
    origin,
    repeat: definition.repeat,
    boundaryPolicies,
    steps,
  }
}

export function boundaryPolicyRecord(policies, values) {
  if (!policies || typeof policies !== "object" || Array.isArray(policies)) {
    throw new TypeError("boundary policies must be a map")
  }
  for (const [name, policy] of Object.entries(policies)) {
    if (!Object.hasOwn(values, name) || !["clamp", "stop_action"].includes(policy)) {
      throw new TypeError(`invalid boundary policy for ${name}`)
    }
  }
  return {...policies}
}

function normalizeStep(step, index) {
  if (!step || typeof step !== "object" || Array.isArray(step) ||
      !Array.isArray(step.actions) || step.actions.length === 0) {
    throw new TypeError(`course.steps[${index}] must contain a nonempty actions list`)
  }
  if (!(step.completion === "all" || step.completion === "any")) {
    throw new TypeError(`course.steps[${index}].completion must be "all" or "any"`)
  }

  const actions = step.actions.map((action, actionIndex) => normalizeAction(action, index, actionIndex))
  const controlledAttributes = actions.flatMap(action => action.attributes)
  if (new Set(controlledAttributes).size !== controlledAttributes.length) {
    throw new TypeError(`course.steps[${index}] cannot control an attribute more than once`)
  }
  return {actions, completion: step.completion}
}

function normalizeAction(action, stepIndex, actionIndex) {
  const label = `course.steps[${stepIndex}].actions[${actionIndex}]`
  if (!action || typeof action !== "object" || Array.isArray(action) ||
      typeof action.attribute !== "string" || action.attribute.length === 0) {
    throw new TypeError(`${label} must include an attribute name`)
  }
  const factors = finiteFactorRecord(action.factors, `${label}.factors`)
  const entries = Object.entries(factors)
  if (entries.length !== 2) throw new TypeError(`${label} must have exactly two factor entries`)
  const categories = entries.map(([key]) => factorCategories[key])
  if (categories.some(category => category === undefined)) {
    throw new TypeError(`${label} contains an unknown factor`)
  }
  if (new Set(categories).size !== 2) {
    throw new TypeError(`${label} must use distinct factor categories`)
  }

  const attributes = action.attributes ?? [action.attribute]
  if (!Array.isArray(attributes) || attributes.length === 0 ||
      attributes.some(attribute => typeof attribute !== "string" || attribute.length === 0) ||
      new Set(attributes).size !== attributes.length) {
    throw new TypeError(`${label}.attributes must be a nonempty list of unique attribute names`)
  }
  for (const [key, factor] of entries) {
    if (key === "milliseconds") {
      if (Array.isArray(factor)) throw new TypeError(`${label}.factors.milliseconds must be scalar`)
    } else if (Array.isArray(factor) && factor.length !== attributes.length) {
      throw new TypeError(`${label}.factors.${key} must match the action vector dimensions`)
    } else if (attributes.length > 1 && !Array.isArray(factor)) {
      throw new TypeError(`${label}.factors.${key} must be a vector matching the action dimensions`)
    }
  }

  const options = action.options ?? {}
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label}.options must be a map`)
  }
  for (const key of Object.keys(options)) {
    if (key !== "on_boundary" && key !== "on_zero" && key !== "acceleration") {
      throw new TypeError(`${label}.options contains unknown option ${key}`)
    }
  }
  if (options.on_boundary !== undefined && !["clamp", "stop_action"].includes(options.on_boundary)) {
    throw new TypeError(`${label}.options.on_boundary must be "clamp" or "stop_action"`)
  }
  if (options.on_zero !== undefined && !["skip_step", "end_course"].includes(options.on_zero)) {
    throw new TypeError(`${label}.options.on_zero must be "skip_step" or "end_course"`)
  }

  const acceleration = options.acceleration ?? 0
  if (Object.hasOwn(options, "acceleration") && !entries.some(([key]) => key === "rate" || key === "base_rate")) {
    throw new TypeError("acceleration requires a rate factor")
  }
  if (Array.isArray(acceleration) ?
    acceleration.length !== attributes.length || !acceleration.every(Number.isFinite) :
    !Number.isFinite(acceleration)) throw new TypeError("acceleration must be finite and match the vector")

  return {
    attribute: action.attribute,
    attributes,
    factors,
    acceleration,
    onBoundary: options.on_boundary,
    onZero: options.on_zero ?? "skip_step",
  }
}

function resolveAction(action, values, baseRates, boundaries, boundaryPolicies) {
  const factors = action.factors
  const amountKey = Object.hasOwn(factors, "add") ? "add" :
    Object.hasOwn(factors, "target") ? "target" : null
  const rateKey = Object.hasOwn(factors, "rate") ? "rate" :
    Object.hasOwn(factors, "base_rate") ? "base_rate" : null

  return action.attributes.map((attribute, index) => {
    const current = values[attribute]
    const amount = amountKey === "add" ? factorComponent(factors.add, index) :
      amountKey === "target" ? factorComponent(factors.target, index) - current : null
    const rate = rateKey === "rate" ? factorComponent(factors.rate, index) :
      rateKey === "base_rate" ? baseRates[attribute] * factorComponent(factors.base_rate, index) : null
    let duration = Object.hasOwn(factors, "milliseconds") ? factors.milliseconds : null
    const acceleration = factorComponent(action.acceleration, index)
    const derived = deriveMotionFactors(amount, rate, duration, acceleration)
    duration = derived.duration
    let stopBoundary = null

    if ((action.onBoundary ?? boundaryPolicies[attribute] ?? "clamp") === "stop_action") {
      const boundary = motionBoundary(current, derived.rate, acceleration, boundaries[attribute])
      if (boundary !== null && boundary.timeMs <= duration) {
        duration = boundary.timeMs
        stopBoundary = boundary.value
      }
    }

    const amountRateAction = amount !== null && rate !== null
    return {
      attribute,
      group: action.attribute,
      rate: derived.rate,
      acceleration,
      durationMs: duration,
      stopBoundary,
      onZero: action.onZero,
      zeroAmountRate: amountRateAction && amount === 0 && derived.duration === 0,
    }
  })
}

function factorComponent(value, index) {
  return Array.isArray(value) ? value[index] : value
}

function motionTime(distance, rate, acceleration) {
  const discriminant = rate * rate + 2 * acceleration * distance
  if (discriminant < 0) return null
  const root = Math.sqrt(discriminant)
  const times = [(-rate + root) / acceleration, (-rate - root) / acceleration].filter(t => t >= 0)
  return times.length ? Math.min(...times) : null
}

function deriveMotionFactors(amount, rate, duration, acceleration) {
  if (acceleration === 0) return deriveFactors(amount, rate, duration)
  if (amount === null && rate !== null && duration !== null) {
    ensurePositiveTime(duration)
    const seconds = duration / 1000
    return checkedFactors(rate * seconds + 0.5 * acceleration * seconds * seconds, rate, duration)
  }
  if (amount !== null && rate !== null && duration === null && rate > 0) {
    const initial = amount < 0 ? -rate : rate
    const seconds = motionTime(amount, initial, acceleration)
    if (seconds === null) throw new RangeError("target is unreachable with the given acceleration")
    return checkedFactors(amount, initial, seconds * 1000)
  }
  throw new TypeError("acceleration requires a rate factor")
}

function motionBoundary(value, rate, acceleration, bounds) {
  if (!bounds) return null
  if (acceleration === 0) {
    const timeMs = timeToBoundary(value, rate, bounds)
    return timeMs === null ? null : {timeMs, value: rate > 0 ? bounds[1] : bounds[0]}
  }
  const times = []
  for (const [index, boundary] of bounds.entries()) {
    if (boundary === value && (index === 0 ? rate < 0 || rate === 0 && acceleration < 0 :
      rate > 0 || rate === 0 && acceleration > 0)) return {timeMs: 0, value: boundary}
    const discriminant = rate * rate + 2 * acceleration * (boundary - value)
    if (discriminant < 0) continue
    const root = Math.sqrt(discriminant)
    times.push(...[(-rate + root) / acceleration, (-rate - root) / acceleration]
      .filter(t => t > 0).map(seconds => ({timeMs: seconds * 1000, value: boundary})))
  }
  return times.reduce((first, next) => !first || next.timeMs < first.timeMs ? next : first, null)
}

function deriveFactors(amount, rate, duration) {
  if (amount !== null && duration !== null) {
    ensurePositiveTime(duration)
    return checkedFactors(amount, amount * 1000 / duration, duration)
  }
  if (rate !== null && duration !== null) {
    ensurePositiveTime(duration)
    return checkedFactors(rate * duration / 1000, rate, duration)
  }
  if (amount !== null && rate !== null) {
    if (rate <= 0) {
      throw new RangeError("rate magnitude must be positive")
    }
    if (amount === 0) return {amount: 0, rate: 0, duration: 0}
    const directedRate = Math.sign(amount) * rate
    return checkedFactors(amount, directedRate, Math.abs(amount / rate) * 1000)
  }
  throw new TypeError("action must supply two distinct factor categories")
}

function checkedFactors(amount, rate, duration) {
  for (const [name, value] of Object.entries({amount, rate, duration})) {
    if (!Number.isFinite(value)) throw new RangeError(`derived ${name} must be finite`)
  }
  return {amount, rate, duration}
}

function ensurePositiveTime(value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError("milliseconds must be positive and finite")
  }
}

function stepDuration(step, actions) {
  const groups = new Map()
  for (const action of actions) {
    groups.set(action.group, Math.max(groups.get(action.group) ?? 0, action.durationMs))
  }
  const durations = [...groups.values()]
  return step.completion === "all" ? Math.max(...durations) : Math.min(...durations)
}

function advanceResolvedActions(actions, values, elapsedBefore, elapsedAfter, boundaries) {
  const nextValues = {...values}
  const changeRates = zeroRates(values)

  for (const action of actions) {
    const name = action.attribute
    const elapsedBeforeAction = Math.min(elapsedBefore, action.durationMs)
    const elapsedAfterAction = Math.min(elapsedAfter, action.durationMs)
    const actionElapsed = Math.max(elapsedAfterAction - elapsedBeforeAction, 0)
    const before = elapsedBeforeAction / 1000, after = elapsedAfterAction / 1000
    const acceleration = action.acceleration ?? 0
    const projected = nextValues[name] + action.rate * (actionElapsed / 1000) +
      0.5 * acceleration * (after * after - before * before)
    const constrained = constrain(projected, action.rate + acceleration * after, boundaries[name])
    const finished = elapsedAfterAction >= action.durationMs
    nextValues[name] = finished && action.stopBoundary !== null ? action.stopBoundary : constrained.value
    changeRates[name] = finished ? 0 : constrained.rate
  }

  return {values: nextValues, changeRates}
}

function timeToBoundary(value, rate, bounds) {
  if (!bounds) return null
  if (rate > 0) return Math.max((bounds[1] - value) / rate * 1000, 0)
  if (rate < 0) return Math.max((bounds[0] - value) / rate * 1000, 0)
  return null
}

function constrain(value, rate, bounds) {
  if (!Number.isFinite(value)) throw new RangeError("projected course value must be finite")
  if (!bounds) return {value, rate}
  const constrainedValue = Math.max(bounds[0], Math.min(bounds[1], value))
  const blocked = (constrainedValue <= bounds[0] && rate < 0) ||
    (constrainedValue >= bounds[1] && rate > 0)
  return {value: constrainedValue, rate: blocked ? 0 : rate}
}

function finiteRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a map of finite numbers`)
  }
  const result = {}
  for (const [name, number] of Object.entries(value)) {
    if (!Number.isFinite(number)) throw new TypeError(`${label}.${name} must be finite`)
    result[name] = number
  }
  return result
}

function finiteFactorRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a map of finite numbers or vectors`)
  }
  const result = {}
  for (const [name, factor] of Object.entries(value)) {
    if (Array.isArray(factor)) {
      if (!factor.every(Number.isFinite)) {
        throw new TypeError(`${label}.${name} must contain finite numbers`)
      }
      result[name] = factor
    } else {
      if (!Number.isFinite(factor)) throw new TypeError(`${label}.${name} must be finite`)
      result[name] = factor
    }
  }
  return result
}

function normalizeBoundaries(boundaries) {
  if (!boundaries || typeof boundaries !== "object" || Array.isArray(boundaries)) {
    throw new TypeError("boundaries must be a map")
  }
  const result = {}
  for (const [name, pair] of Object.entries(boundaries)) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isFinite) || pair[0] > pair[1]) {
      throw new TypeError(`boundaries.${name} must be an ascending finite pair`)
    }
    result[name] = pair
  }
  return result
}

function assertKnownAttributes(record, values, label) {
  for (const name of Object.keys(record)) {
    if (!Object.hasOwn(values, name)) {
      throw new TypeError(`${label} contains unknown attribute ${JSON.stringify(name)}`)
    }
  }
}

function assertSameAttributes(expected, actual, label) {
  for (const name of Object.keys(actual)) {
    if (!Object.hasOwn(expected, name)) {
      throw new TypeError(`${label} contains unknown attribute ${JSON.stringify(name)}`)
    }
  }
  for (const name of Object.keys(expected)) {
    if (!Object.hasOwn(actual, name)) {
      throw new TypeError(`${label} is missing attribute ${JSON.stringify(name)}`)
    }
  }
}

function zeroRates(values) {
  return Object.fromEntries(Object.keys(values).map(name => [name, 0]))
}
