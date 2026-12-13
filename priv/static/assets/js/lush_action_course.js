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
      if (!Object.hasOwn(course.origin, action.attribute)) {
        throw new TypeError(`action references unknown attribute ${JSON.stringify(action.attribute)}`)
      }
      if (Object.hasOwn(action.factors, "base_rate") &&
          (!Number.isFinite(baseRateValues[action.attribute]) || baseRateValues[action.attribute] <= 0)) {
        throw new TypeError(`baseRates.${action.attribute} must be positive and finite`)
      }
      validateStaticActionFactors(action, baseRateValues)
    }
  }

  for (const action of course.steps[0].actions) {
    resolveAction(action, course.origin, baseRateValues, boundaryValues)
  }

  return {
    definition: course,
    baseRates: baseRateValues,
    boundaries: boundaryValues,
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
    const rate = rateKey === "rate" ? factors.rate : baseRates[action.attribute] * factors.base_rate
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new RangeError("rate magnitude must be positive and finite")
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
        resolvedActions = step.actions.map(action =>
          resolveAction(action, nextValues, cursor.baseRates, cursor.boundaries),
        )
      } catch (error) {
        if (!(error instanceof RangeError)) throw error
        progress = {...progress, completed: true, invalidReason: error.message}
        return result(cursor, progress, nextValues, zeroRates(nextValues))
      }
      progress = {...progress, resolvedActions}

      const zeroAmountRateActions = resolvedActions.filter(action => action.zeroAmountRate)
      if (zeroAmountRateActions.length > 0) {
        if (zeroAmountRateActions.some(action => action.onZero === "end_course")) {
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
  const steps = definition.steps.map((step, index) => normalizeStep(step, index))
  return {
    id: definition.id,
    startedAt: definition.started_at,
    origin,
    repeat: definition.repeat,
    steps,
  }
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
  if (new Set(actions.map(action => action.attribute)).size !== actions.length) {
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
  const factors = finiteRecord(action.factors, `${label}.factors`)
  const entries = Object.entries(factors)
  if (entries.length !== 2) throw new TypeError(`${label} must have exactly two factor entries`)
  const categories = entries.map(([key]) => factorCategories[key])
  if (categories.some(category => category === undefined)) {
    throw new TypeError(`${label} contains an unknown factor`)
  }
  if (new Set(categories).size !== 2) {
    throw new TypeError(`${label} must use distinct factor categories`)
  }

  const options = action.options ?? {}
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label}.options must be a map`)
  }
  for (const key of Object.keys(options)) {
    if (key !== "on_boundary" && key !== "on_zero") {
      throw new TypeError(`${label}.options contains unknown option ${key}`)
    }
  }
  if (options.on_boundary !== undefined && !["clamp", "stop_action"].includes(options.on_boundary)) {
    throw new TypeError(`${label}.options.on_boundary must be "clamp" or "stop_action"`)
  }
  if (options.on_zero !== undefined && !["skip_step", "end_course"].includes(options.on_zero)) {
    throw new TypeError(`${label}.options.on_zero must be "skip_step" or "end_course"`)
  }

  return {
    attribute: action.attribute,
    factors,
    onBoundary: options.on_boundary ?? "clamp",
    onZero: options.on_zero ?? "skip_step",
  }
}

function resolveAction(action, values, baseRates, boundaries) {
  const current = values[action.attribute]
  const factors = action.factors
  const amountKey = Object.hasOwn(factors, "add") ? "add" :
    Object.hasOwn(factors, "target") ? "target" : null
  const rateKey = Object.hasOwn(factors, "rate") ? "rate" :
    Object.hasOwn(factors, "base_rate") ? "base_rate" : null

  const amount = amountKey === "add" ? factors.add :
    amountKey === "target" ? factors.target - current : null
  const rate = rateKey === "rate" ? factors.rate :
    rateKey === "base_rate" ? baseRates[action.attribute] * factors.base_rate : null
  let duration = Object.hasOwn(factors, "milliseconds") ? factors.milliseconds : null
  const derived = deriveFactors(amount, rate, duration)
  duration = derived.duration

  if (action.onBoundary === "stop_action") {
    const boundaryMs = timeToBoundary(current, derived.rate, boundaries[action.attribute])
    if (boundaryMs !== null) duration = Math.min(duration, boundaryMs)
  }

  const amountRateAction = amount !== null && rate !== null
  return {
    attribute: action.attribute,
    rate: derived.rate,
    durationMs: duration,
    onZero: action.onZero,
    zeroAmountRate: amountRateAction && amount === 0 && derived.duration === 0,
  }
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
  const durations = actions.map(action => action.durationMs)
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
    const projected = nextValues[name] + action.rate * (actionElapsed / 1000)
    const constrained = constrain(projected, action.rate, boundaries[name])
    nextValues[name] = constrained.value
    changeRates[name] = elapsedAfter >= action.durationMs ? 0 : constrained.rate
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
