/** Advance named scalar attributes without reading or writing a renderer. */
export function advanceAttributes({values, changeRates = {}, boundaries = {}, elapsedMs = 0} = {}) {
  const attributeValues = finiteRecord(values, "values")
  const rates = finiteRecord(changeRates, "changeRates")
  const bounds = boundaryRecord(boundaries)

  if (!Number.isFinite(elapsedMs)) {
    throw new TypeError("elapsedMs must be a finite number")
  }

  for (const name of Object.keys(rates)) {
    if (!Object.hasOwn(attributeValues, name)) {
      throw new TypeError(`changeRates contains unknown attribute ${JSON.stringify(name)}`)
    }
  }

  for (const name of Object.keys(bounds)) {
    if (!Object.hasOwn(attributeValues, name)) {
      throw new TypeError(`boundaries contains unknown attribute ${JSON.stringify(name)}`)
    }
  }

  const elapsedSeconds = Math.max(0, elapsedMs) / 1000
  const nextValues = []
  const nextRates = []

  for (const [name, value] of Object.entries(attributeValues)) {
    const rate = rates[name] ?? 0
    const pair = bounds[name]
    const projected = value + rate * elapsedSeconds
    if (!Number.isFinite(projected)) {
      throw new RangeError(`projected value for attribute ${JSON.stringify(name)} is not finite`)
    }
    const nextValue = pair
      ? Math.max(pair[0], Math.min(pair[1], projected))
      : projected

    const movingOutwardAtBoundary = pair && (
      (nextValue <= pair[0] && rate < 0) ||
      (nextValue >= pair[1] && rate > 0)
    )

    nextValues.push([name, nextValue])
    nextRates.push([name, movingOutwardAtBoundary ? 0 : rate])
  }

  return {values: Object.fromEntries(nextValues), changeRates: Object.fromEntries(nextRates)}
}

/** Create a renderer-independent owner of named client values and server samples. */
export function createActorRuntime({
  values,
  changeRates = {},
  boundaries = {},
  vectors = {},
  sampledAtMs = 0,
} = {}) {
  let currentValues = finiteRecord(values, "values")
  let currentRates = completeRates(currentValues, changeRates)
  const attributeBounds = boundaryRecord(boundaries)
  const reconciledVectors = vectorRecord(vectors, currentValues)

  if (!Number.isFinite(sampledAtMs)) {
    throw new TypeError("sampledAtMs must be a finite number")
  }

  for (const name of Object.keys(attributeBounds)) {
    if (!Object.hasOwn(currentValues, name)) {
      throw new TypeError(`boundaries contains unknown attribute ${JSON.stringify(name)}`)
    }
  }

  let localSampledAtMs = sampledAtMs
  let lastServerSampleAtMs = null
  let lastServerSample = null

  function snapshot() {
    return {
      values: Object.fromEntries(Object.entries(currentValues)),
      changeRates: Object.fromEntries(Object.entries(currentRates)),
      sampledAtMs: localSampledAtMs,
    }
  }

  function sample(nowMs) {
    if (!Number.isFinite(nowMs)) throw new TypeError("sample time must be a finite number")
    if (nowMs < localSampledAtMs) return snapshot()

    const advanced = advanceAttributes({
      values: currentValues,
      changeRates: currentRates,
      boundaries: attributeBounds,
      elapsedMs: nowMs - localSampledAtMs,
    })
    currentValues = advanced.values
    currentRates = advanced.changeRates
    localSampledAtMs = nowMs
    return snapshot()
  }

  function receive(serverSample, {
    clientNowMs,
    serverMinusClientMs = null,
    threshold,
    reconcile = true,
  } = {}) {
    if (!serverSample || typeof serverSample !== "object" || Array.isArray(serverSample)) {
      throw new TypeError("serverSample must be a map")
    }
    if (!Number.isFinite(serverSample.sampled_at_ms)) {
      throw new TypeError("serverSample.sampled_at_ms must be a finite number")
    }
    if (!Number.isFinite(clientNowMs) ||
        (serverMinusClientMs !== null && !Number.isFinite(serverMinusClientMs))) {
      throw new TypeError("clientNowMs must be finite and serverMinusClientMs must be finite or null")
    }
    if (reconcile && Object.keys(reconciledVectors).length > 0) {
      validateThresholds(threshold, Object.keys(reconciledVectors))
    }
    if (clientNowMs < localSampledAtMs) {
      throw new RangeError("clientNowMs cannot precede the current logical state")
    }
    if (lastServerSampleAtMs !== null && serverSample.sampled_at_ms < lastServerSampleAtMs) {
      return {
        accepted: false,
        state: snapshot(),
        serverSample: copyServerSample(lastServerSample),
      }
    }

    const clientState = sample(clientNowMs)
    const incomingValues = finiteRecord(serverSample.values, "serverSample.values")
    assertSameAttributes(currentValues, incomingValues, "serverSample.values")
    const incomingRates = completeRates(incomingValues, serverSample.change_rates ?? {})
    const projectedServer = advanceAttributes({
      values: incomingValues,
      changeRates: incomingRates,
      boundaries: attributeBounds,
      elapsedMs: serverMinusClientMs === null
        ? 0
        : Math.max(0, clientNowMs + serverMinusClientMs - serverSample.sampled_at_ms),
    })

    const vectorActionEntries = []
    const snappedAttributes = new Set()
    if (reconcile) {
      for (const [vector, members] of Object.entries(reconciledVectors)) {
        const divergence = Math.hypot(...members.map(attribute =>
          clientState.values[attribute] - projectedServer.values[attribute]))
        const vectorThreshold = typeof threshold === "number" ? threshold : threshold[vector]
        const action = divergence > vectorThreshold ? "snap" : "preserve"
        vectorActionEntries.push([vector, {divergence, action}])
        if (action === "snap") members.forEach(attribute => snappedAttributes.add(attribute))
      }
    } else {
      Object.keys(currentValues).forEach(attribute => snappedAttributes.add(attribute))
    }
    const vectorActions = Object.fromEntries(vectorActionEntries)

    currentValues = Object.fromEntries(Object.entries(clientState.values).map(([attribute, value]) =>
      [attribute, snappedAttributes.has(attribute) ? projectedServer.values[attribute] : value]))
    currentRates = Object.fromEntries(Object.entries(clientState.changeRates))

    if (snappedAttributes.size) {
      const bounded = advanceAttributes({
        values: currentValues,
        changeRates: currentRates,
        boundaries: attributeBounds,
        elapsedMs: 0,
      })
      currentValues = bounded.values
      currentRates = bounded.changeRates
    }

    localSampledAtMs = clientNowMs
    lastServerSampleAtMs = serverSample.sampled_at_ms
    lastServerSample = {
      sampled_at_ms: serverSample.sampled_at_ms,
      values: incomingValues,
      change_rates: incomingRates,
    }

    return {
      accepted: true,
      state: snapshot(),
      projectedServerValues: projectedServer.values,
      vectorActions,
      serverSample: copyServerSample(lastServerSample),
    }
  }

  function latestServerSample() {
    return lastServerSample === null ? null : copyServerSample(lastServerSample)
  }

  return {sample, receive, latestServerSample}
}

/** Attach named actor runtimes to pushed LiveView samples without a DOM dependency. */
export function createActorAdapter({onState, thresholdForActor} = {}) {
  const actors = new Map()
  if (thresholdForActor !== undefined && typeof thresholdForActor !== "function") {
    throw new TypeError("thresholdForActor must be a function")
  }

  function attachActor(actor, config) {
    if (typeof actor !== "string" || actor.length === 0) {
      throw new TypeError("actor name must be a nonempty string")
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new TypeError("actor config must be a map")
    }
    const reconciliation = config.reconciliation ?? null
    const runtime = createActorRuntime({
      values: config.values ?? config.initialValues,
      changeRates: config.change_rates ?? config.changeRates ?? {},
      boundaries: config.boundaries ?? {},
      vectors: config.vectors ?? {},
      sampledAtMs: config.sampled_at_ms ?? config.sampledAtMs ?? 0,
    })
    const entry = {
      runtime,
      reconciliation,
      changeRateBases: config.change_rate_bases ?? config.changeRateBases ?? {},
    }
    actors.set(actor, entry)
    return runtime
  }

  function receiveSnapshot(snapshot, {
    clientNowMs = performance.now(),
    serverMinusClientMs = null,
    threshold,
  } = {}) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new TypeError("actor snapshot must be a map")
    }
    const actor = snapshot.actor
    if (typeof actor !== "string" || actor.length === 0) {
      throw new TypeError("actor snapshot must include a nonempty actor name")
    }
    if (!Number.isFinite(clientNowMs)) throw new TypeError("clientNowMs must be a finite number")
    const entry = actors.get(actor)
    const reconciliation = snapshot.reconciliation ?? entry?.reconciliation ?? null
    const thresholdValue = threshold ?? thresholdForActor?.(actor, snapshot) ??
      reconciliationThresholds(snapshot, reconciliation, entry?.changeRateBases)
    const isClientResponsive = clientResponsive(reconciliation)

    let activeEntry = entry
    let initial = false
    if (!activeEntry) {
      const initialValues = finiteRecord(snapshot.values, "actor snapshot values")
      const initialRates = completeRates(initialValues, snapshot.change_rates ?? {})
      const initialElapsedMs = serverMinusClientMs === null
        ? 0
        : Math.max(0, clientNowMs + serverMinusClientMs - snapshot.sampled_at_ms)
      const projected = advanceAttributes({
        values: initialValues,
        changeRates: initialRates,
        boundaries: snapshot.boundaries ?? {},
        elapsedMs: initialElapsedMs,
      })
      attachActor(actor, {
        values: projected.values,
        changeRates: projected.changeRates,
        changeRateBases: snapshot.change_rate_bases ?? {},
        boundaries: snapshot.boundaries ?? {},
        vectors: snapshot.vectors ?? {},
        sampledAtMs: clientNowMs,
        reconciliation,
      })
      activeEntry = actors.get(actor)
      initial = true
    }

    const result = activeEntry.runtime.receive({
      sampled_at_ms: snapshot.sampled_at_ms,
      values: snapshot.values,
      change_rates: snapshot.change_rates ?? {},
    }, {
      clientNowMs,
      serverMinusClientMs,
      threshold: thresholdValue,
      reconcile: isClientResponsive,
    })
    activeEntry.reconciliation = reconciliation

    const enriched = {...result, initial}
    if (result.accepted && typeof onState === "function") {
      onState(actor, result.state, enriched)
    }
    return enriched
  }

  function getState(actor, nowMs = performance.now()) {
    return actors.get(actor)?.runtime.sample(nowMs) ?? null
  }

  function latestServerSample(actor) {
    return actors.get(actor)?.runtime.latestServerSample() ?? null
  }

  function listActors() {
    return [...actors.keys()]
  }

  return {attachActor, receiveSnapshot, getState, latestServerSample, listActors}
}

function finiteRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a map of finite numbers`)
  }

  const entries = Object.entries(value)
  for (const [name, number] of entries) {
    if (!Number.isFinite(number)) {
      throw new TypeError(`${label}.${name} must be a finite number`)
    }
  }
  return Object.fromEntries(entries)
}

function boundaryRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("boundaries must be a map of numeric endpoint pairs")
  }

  const entries = Object.entries(value)
  for (const [name, pair] of entries) {
    if (!Array.isArray(pair) || pair.length !== 2 ||
        !pair.every(Number.isFinite) || pair[0] > pair[1]) {
      throw new TypeError(`boundaries.${name} must be an ascending numeric endpoint pair`)
    }
  }
  return Object.fromEntries(entries)
}

function completeRates(values, rates) {
  const providedRates = finiteRecord(rates, "changeRates")
  assertSameAttributes(values, providedRates, "changeRates", {allowMissing: true})
  return Object.fromEntries(Object.keys(values).map(name => [name, providedRates[name] ?? 0]))
}

function assertSameAttributes(expected, actual, label, {allowMissing = false} = {}) {
  for (const name of Object.keys(actual)) {
    if (!Object.hasOwn(expected, name)) {
      throw new TypeError(`${label} contains unknown attribute ${JSON.stringify(name)}`)
    }
  }
  if (!allowMissing) {
    for (const name of Object.keys(expected)) {
      if (!Object.hasOwn(actual, name)) {
        throw new TypeError(`${label} is missing attribute ${JSON.stringify(name)}`)
      }
    }
  }
}

function vectorRecord(value, attributes) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("vectors must be a map of attribute lists")
  }

  const vectorEntries = []
  for (const [name, members] of Object.entries(value)) {
    if (!Array.isArray(members) || members.length === 0 ||
        !members.every(member => typeof member === "string")) {
      throw new TypeError(`vectors.${name} must be a nonempty list of attribute names`)
    }
    if (new Set(members).size !== members.length) {
      throw new TypeError(`vectors.${name} cannot contain duplicate attributes`)
    }
    for (const member of members) {
      if (!Object.hasOwn(attributes, member)) {
        throw new TypeError(`vectors.${name} references unknown attribute ${JSON.stringify(member)}`)
      }
    }
    vectorEntries.push([name, [...members]])
  }
  return Object.fromEntries(vectorEntries)
}

function copyServerSample(sample) {
  return {
    sampled_at_ms: sample.sampled_at_ms,
    values: Object.fromEntries(Object.entries(sample.values)),
    change_rates: Object.fromEntries(Object.entries(sample.change_rates)),
  }
}

function clientResponsive(reconciliation) {
  const mode = reconciliation && typeof reconciliation === "object"
    ? reconciliation.mode
    : reconciliation
  return mode === "client_responsive" || mode === "client-responsive"
}

function validateThresholds(threshold, vectors) {
  if (Number.isFinite(threshold) && threshold >= 0) return
  if (!threshold || typeof threshold !== "object" || Array.isArray(threshold)) {
    throw new TypeError("threshold must be a nonnegative number or a map by vector name")
  }
  for (const vector of vectors) {
    if (!Number.isFinite(threshold[vector]) || threshold[vector] < 0) {
      throw new TypeError(`threshold.${vector} must be a nonnegative finite number`)
    }
  }
}

function reconciliationThresholds(snapshot, reconciliation, configuredBases = {}) {
  const config = reconciliation && typeof reconciliation === "object" ? reconciliation : {}
  const explicit = config.snap_threshold ?? config.snapThreshold ?? config.threshold ?? snapshot.snap_threshold
  if (explicit !== undefined) {
    if (Number.isFinite(explicit) && explicit >= 0) return explicit
    if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) return explicit
    throw new TypeError("configured snap threshold must be a nonnegative number or vector map")
  }

  const windowMs = config.snap_window_ms ?? config.snapWindowMs ?? snapshot.snap_window_ms ?? 500
  if (!Number.isFinite(windowMs) || windowMs < 0) {
    throw new TypeError("snap window must be a nonnegative finite number of milliseconds")
  }

  const values = finiteRecord(snapshot.values, "actor snapshot values")
  const vectors = vectorRecord(snapshot.vectors ?? {}, values)
  const bases = finiteRecord(snapshot.change_rate_bases ?? configuredBases, "change_rate_bases")
  const thresholds = []
  for (const [vector, members] of Object.entries(vectors)) {
    const memberBases = members.map(attribute => bases[attribute])
    if (!memberBases.every(rate => Number.isFinite(rate) && rate > 0)) {
      throw new TypeError(`client-responsive vector ${JSON.stringify(vector)} requires positive change_rate_bases`)
    }
    thresholds.push([vector, Math.max(...memberBases) * windowMs / 1000])
  }
  return Object.fromEntries(thresholds)
}
