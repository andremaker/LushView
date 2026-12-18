import {advanceActionCourse, boundaryPolicyRecord, courseProgress, startActionCourse} from "./lush_action_course.js"

/** Compare logical values already sampled at the same timestamp. */
export function compareTemporal(local, remote, vectors) {
  const attributes = Object.fromEntries(Object.entries(remote).map(([name, value]) => [name, value - local[name]]))
  return {attributes, different: Object.values(attributes).some(value => value !== 0),
    vectors: Object.fromEntries(Object.entries(vectors).map(([name, members]) => {
    const delta = Object.fromEntries(members.map(member => [member, remote[member] - local[member]]))
    return [name, {delta, divergence: Math.hypot(...Object.values(delta)),
      different: Object.values(delta).some(value => value !== 0)}]
  }))}
}

/** Evaluate sample-time and present logical comparisons without changing state. */
export function evaluateTemporal(comparison, threshold, policy) {
  const present = comparison.present ?? comparison
  return Object.fromEntries(Object.entries(comparison.vectors).map(([name, result]) => {
    const current = present.vectors[name]
    const limit = typeof threshold === "number" ? threshold : threshold?.[name] ?? 0
    // Correct only when both comparisons exceed the tolerance.
    const action = policy === "client_authoritative" ? "preserve" :
      policy === "server_authoritative" ? (current.different ? "correct" : "preserve") :
      result.divergence > limit && current.divergence > limit
        ? "correct" : "preserve"
    return [name, action]
  }))
}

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
    const rate = Object.hasOwn(rates, name) ? rates[name] : 0
    const pair = Object.hasOwn(bounds, name) ? bounds[name] : null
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
  correction: correctionOption,
  extrapolation: extrapolationOption,
} = {}) {
  let currentValues = finiteRecord(values, "values")
  let currentRates = completeRates(currentValues, changeRates)
  const attributeBounds = boundaryRecord(boundaries)
  const reconciledVectors = vectorRecord(vectors, currentValues)
  const correctionConfig = normalizeCorrection(correctionOption)
  const extrapolationConfig = normalizeExtrapolation(extrapolationOption)
  let correctionOffsets = {}
  let extrapolationDeadlines = {}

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
  let lastServerSampleReceivedAtMs = null
  let lastServerSample = null
  let actionCourseCursor = null
  let actionCourseId = null
  let actionCourseStartedAt = null
  let actionCourseStartedAtIsServerTime = true
  let actionCourseElapsedMs = 0
  let actionCourseActive = false
  let snapRecovery = null
  let lastRecoverySnapSampleAtMs = null
  let serverCourseCheckpoint = null
  let history = []
  let lastComparedServerAtMs = null
  const receivedSamples = new Set()

  // Store immutable logical checkpoints, including the course cursor. Rendering
  // offsets never enter this history.
  function rememberLogical() {
    const checkpoint = {at: localSampledAtMs, values: {...currentValues}, rates: {...currentRates},
      cursor: actionCourseCursor, active: actionCourseActive, deadlines: {...extrapolationDeadlines}}
    history = [checkpoint, ...history.filter(entry => entry.at !== checkpoint.at &&
      entry.at >= checkpoint.at - 5000)].slice(0, 1024)
  }

  function logicalAt(at) {
    if (at < localSampledAtMs - 5000 || at > localSampledAtMs) return null
    const checkpoint = history.find(entry => entry.at <= at)
    if (!checkpoint) return null
    const elapsedMs = at - checkpoint.at
    if (checkpoint.cursor && checkpoint.active) {
      return advanceActionCourse(checkpoint.cursor, checkpoint.values, elapsedMs).values
    }
    const values = {...checkpoint.values}
    for (const name of Object.keys(values)) {
      const deadline = checkpoint.deadlines[name] ?? Infinity
      const duration = Math.max(0, Math.min(at, deadline) - checkpoint.at)
      const advanced = advanceAttributes({values: {[name]: values[name]},
        changeRates: {[name]: checkpoint.rates[name]},
        boundaries: Object.hasOwn(attributeBounds, name) ? {[name]: attributeBounds[name]} : {},
        elapsedMs: duration})
      values[name] = advanced.values[name]
    }
    return values
  }

  rememberLogical()

  function snapshot(presented = true) {
    const sampled = {
      values: Object.fromEntries(Object.entries(currentValues).map(([name, value]) => {
        const offset = presented && Object.hasOwn(correctionOffsets, name) ? correctionOffsets[name] : 0
        const adjusted = value + offset
        const bounds = Object.hasOwn(attributeBounds, name) ? attributeBounds[name] : null
        return [name, bounds && offset !== 0 ? Math.max(bounds[0], Math.min(bounds[1], adjusted)) : adjusted]
      })),
      changeRates: Object.fromEntries(Object.entries(currentRates)),
      sampledAtMs: localSampledAtMs,
      courseActive: actionCourseActive,
      courseId: actionCourseId,
      courseOrigin: actionCourseCursor
        ? Object.fromEntries(Object.entries(actionCourseCursor.definition.origin))
        : null,
      courseProgress: actionCourseCursor ? courseProgress(actionCourseCursor) : null,
    }

    if (presented && Object.keys(correctionOffsets).length > 0) sampled.correctionActive = true

    return sampled
  }

  function preservePresentation(previous) {
    correctionOffsets = Object.fromEntries(Object.entries(currentValues)
      .map(([name, value]) => [name, previous.values[name] - value])
      .filter(([, offset]) => Math.abs(offset) > 1e-6))
    discardBoundaryCorrections()
  }

  function discardBoundaryCorrections() {
    for (const name of Object.keys(correctionOffsets)) {
      const bounds = Object.hasOwn(attributeBounds, name) ? attributeBounds[name] : null
      if (bounds && currentRates[name] === 0 &&
          (currentValues[name] === bounds[0] || currentValues[name] === bounds[1])) {
        delete correctionOffsets[name]
      }
    }
  }

  function projectCourseSample(course, values, sampledAtMs, ageMs, baseRates, boundaries) {
    const elapsedMs = Math.max(0, sampledAtMs - course.started_at)
    const checkpoint = serverCourseCheckpoint
    let cursor
    if (checkpoint && checkpoint.id === course.id && checkpoint.startedAt === course.started_at &&
        sameNumericRecord(checkpoint.origin, course.origin) && elapsedMs >= checkpoint.elapsedMs) {
      cursor = advanceActionCourse(checkpoint.cursor, checkpoint.values, elapsedMs - checkpoint.elapsedMs).cursor
    } else {
      const initial = startActionCourse(course, {baseRates, boundaries})
      cursor = advanceActionCourse(initial, course.origin, elapsedMs).cursor
    }
    serverCourseCheckpoint = {id: course.id, startedAt: course.started_at, origin: {...course.origin},
      elapsedMs, cursor, values: {...values}}
    return advanceActionCourse(cursor, values, ageMs)
  }

  function advanceSnapRecovery(nowMs) {
    if (!snapRecovery) return null
    if (nowMs >= snapRecovery.expiresAtMs) {
      snapRecovery = null
      return null
    }

    const elapsedMs = Math.max(0, nowMs - snapRecovery.sampledAtMs)
    if (elapsedMs > 0) {
      if (snapRecovery.courseCursor && snapRecovery.courseActive) {
        const advanced = advanceActionCourse(snapRecovery.courseCursor, snapRecovery.values, elapsedMs)
        snapRecovery.courseCursor = advanced.cursor
        snapRecovery.values = advanced.values
        snapRecovery.changeRates = advanced.changeRates
        snapRecovery.courseActive = !advanced.completed
      } else {
        const advanced = advanceAttributes({
          values: snapRecovery.values,
          changeRates: snapRecovery.changeRates,
          boundaries: attributeBounds,
          elapsedMs,
        })
        snapRecovery.values = advanced.values
        snapRecovery.changeRates = advanced.changeRates
      }
      snapRecovery.sampledAtMs = nowMs
    }

    return snapRecovery
  }

  function advanceCourseBy(elapsedMs) {
    if (!actionCourseCursor || !actionCourseActive) return snapshot()
    const advanced = advanceActionCourse(actionCourseCursor, currentValues, Math.max(0, elapsedMs))
    actionCourseCursor = advanced.cursor
    currentValues = advanced.values
    currentRates = advanced.changeRates
    actionCourseElapsedMs += Math.max(0, elapsedMs)
    actionCourseActive = !advanced.completed
    return snapshot()
  }

  function sample(nowMs) {
    if (!Number.isFinite(nowMs)) throw new TypeError("sample time must be a finite number")
    if (nowMs < localSampledAtMs) return snapshot()

    rememberLogical()
    const elapsedMs = nowMs - localSampledAtMs
    if (actionCourseCursor && actionCourseActive) {
      advanceCourseBy(elapsedMs)
    } else {
      const expired = extrapolationConfig
        ? Object.entries(extrapolationDeadlines).filter(([, deadline]) => nowMs >= deadline) : []
      const advancingRates = expired.length ? {...currentRates} : currentRates
      for (const [name] of expired) advancingRates[name] = 0
      const advanced = advanceAttributes({
        values: currentValues,
        changeRates: advancingRates,
        boundaries: attributeBounds,
        elapsedMs,
      })
      for (const [name, deadline] of expired) {
        const bounded = advanceAttributes({
          values: {[name]: currentValues[name]},
          changeRates: {[name]: currentRates[name]},
          boundaries: Object.hasOwn(attributeBounds, name) ? {[name]: attributeBounds[name]} : {},
          elapsedMs: Math.max(0, deadline - localSampledAtMs),
        })
        advanced.values[name] = bounded.values[name]
        advanced.changeRates[name] = 0
        delete extrapolationDeadlines[name]
      }
      currentValues = advanced.values
      currentRates = advanced.changeRates
    }
    localSampledAtMs = nowMs
    if (elapsedMs > 0 && correctionConfig.mode === "smooth") {
      const decay = Math.exp(-elapsedMs / correctionConfig.time_constant_ms)
      correctionOffsets = Object.fromEntries(Object.entries(correctionOffsets)
        .map(([name, offset]) => [name, offset * decay])
        .filter(([, offset]) => Math.abs(offset) > 1e-6))
    }
    discardBoundaryCorrections()
    advanceSnapRecovery(nowMs)
    rememberLogical()
    return snapshot()
  }

  function reportSample(nowMs) {
    const state = sample(nowMs)
    const reportState = correctionConfig.mode === "smooth" ? snapshot(false) : state
    const recovery = advanceSnapRecovery(nowMs)
    if (!recovery) return reportState

    return {
      ...reportState,
      values: Object.fromEntries(Object.entries(reportState.values).map(([attribute, value]) => [
        attribute,
        recovery.attributes.has(attribute) ? recovery.values[attribute] : value,
      ])),
      changeRates: Object.fromEntries(Object.entries(reportState.changeRates).map(([attribute, rate]) => [
        attribute,
        recovery.attributes.has(attribute) ? recovery.changeRates[attribute] : rate,
      ])),
      recoveringFromSnap: true,
    }
  }

  function courseIdentity(course) {
    return course && typeof course.id === "string" && course.id.length > 0
      ? course.id
      : null
  }

  function courseElapsedAt(course, clientNowMs, serverMinusClientMs, serverSampledAtMs) {
    const serverNowMs = serverMinusClientMs === null
      ? serverSampledAtMs
      : clientNowMs + serverMinusClientMs
    return Math.max(0, serverNowMs - course.started_at)
  }

  function installCourse(course, baseRates, boundaries, elapsedMs, startedAtIsServerTime = true) {
    extrapolationDeadlines = {}
    if (course === null) {
      actionCourseCursor = null
      actionCourseId = null
      actionCourseStartedAt = null
      actionCourseStartedAtIsServerTime = true
      actionCourseElapsedMs = 0
      actionCourseActive = false
      currentRates = Object.fromEntries(Object.keys(currentValues).map(attribute => [attribute, 0]))
      return null
    }

    const identity = courseIdentity(course)
    if (identity === null || !Number.isFinite(course.started_at)) {
      throw new TypeError("course must include a nonempty string id and finite started_at")
    }
    const cursor = startActionCourse(course, {baseRates, boundaries})
    const origin = finiteRecord(course.origin, "course.origin")
    assertSameAttributes(currentValues, origin, "course.origin")
    const initial = advanceActionCourse(cursor, origin, elapsedMs)
    actionCourseCursor = initial.cursor
    actionCourseId = identity
    actionCourseStartedAt = course.started_at
    actionCourseStartedAtIsServerTime = startedAtIsServerTime
    actionCourseElapsedMs = Math.max(0, elapsedMs)
    currentValues = initial.values
    currentRates = initial.changeRates
    actionCourseActive = !initial.completed
    return initial
  }

  function catchUpCourse(elapsedMs) {
    const gap = Math.max(0, elapsedMs - actionCourseElapsedMs)
    if (gap > 0 && actionCourseCursor && actionCourseActive) advanceCourseBy(gap)
  }

  function setServerClockOffset(serverMinusClientMs, nowMs) {
    if (serverMinusClientMs !== null && !Number.isFinite(serverMinusClientMs)) {
      throw new TypeError("serverMinusClientMs must be finite or null")
    }
    const previous = sample(nowMs)
    if (serverMinusClientMs !== null && actionCourseCursor && actionCourseActive &&
        !actionCourseStartedAtIsServerTime) {
      actionCourseStartedAt += serverMinusClientMs
      actionCourseCursor = {
        ...actionCourseCursor,
        definition: {...actionCourseCursor.definition, startedAt: actionCourseStartedAt},
      }
      actionCourseStartedAtIsServerTime = true
    }
    if (serverMinusClientMs !== null && actionCourseCursor && actionCourseActive) {
      catchUpCourse(Math.max(0, nowMs + serverMinusClientMs - actionCourseStartedAt))
    }
    if (correctionConfig.mode === "smooth") preservePresentation(previous)
    return snapshot()
  }

  function setChangeRates(changeRates, nowMs, {cancelCourse = false} = {}) {
    sample(nowMs)
    extrapolationDeadlines = {}
    if (cancelCourse) cancelActionCourse()
    currentRates = completeRates(currentValues, changeRates)
    const bounded = advanceAttributes({
      values: currentValues,
      changeRates: currentRates,
      boundaries: attributeBounds,
      elapsedMs: 0,
    })
    currentRates = bounded.changeRates
    if (snapRecovery) {
      const recovery = advanceAttributes({
        values: snapRecovery.values,
        changeRates: completeRates(snapRecovery.values, changeRates),
        boundaries: attributeBounds,
        elapsedMs: 0,
      })
      snapRecovery.changeRates = recovery.changeRates
    }
    return snapshot()
  }

  function cancelActionCourse() {
    actionCourseCursor = null
    actionCourseId = null
    actionCourseStartedAt = null
    actionCourseStartedAtIsServerTime = true
    actionCourseElapsedMs = 0
    actionCourseActive = false
    if (snapRecovery) {
      snapRecovery.courseCursor = null
      snapRecovery.courseActive = false
    }
  }

  function startCourse(definition, {
    nowMs,
    startedAtMs = nowMs,
    baseRates = {},
    boundaries = attributeBounds,
    serverMinusClientMs = null,
  } = {}) {
    if (!Number.isFinite(nowMs) || !Number.isFinite(startedAtMs)) {
      throw new TypeError("course start times must be finite")
    }
    if (serverMinusClientMs !== null && !Number.isFinite(serverMinusClientMs)) {
      throw new TypeError("serverMinusClientMs must be finite or null")
    }
    sample(nowMs)
    const course = {
      ...definition,
      origin: Object.fromEntries(Object.entries(currentValues)),
      started_at: startedAtMs,
    }
    installCourse(
      course,
      finiteRecord(baseRates, "baseRates"),
      boundaryRecord(boundaries),
      0,
      serverMinusClientMs !== null,
    )
    if (snapRecovery) {
      const recoveryCourse = {
        ...definition,
        origin: Object.fromEntries(Object.entries(snapRecovery.values)),
        started_at: startedAtMs,
      }
      const recoveryCursor = startActionCourse(recoveryCourse, {
        baseRates: finiteRecord(baseRates, "baseRates"),
        boundaries: boundaryRecord(boundaries),
      })
      const recoveryInitial = advanceActionCourse(recoveryCursor, recoveryCourse.origin, 0)
      snapRecovery.courseCursor = recoveryInitial.cursor
      snapRecovery.values = recoveryInitial.values
      snapRecovery.changeRates = recoveryInitial.changeRates
      snapRecovery.courseActive = !recoveryInitial.completed
    }
    localSampledAtMs = nowMs
    return snapshot()
  }

  function applyDisplacement(delta, nowMs) {
    sample(nowMs)
    extrapolationDeadlines = {}
    const displacement = finiteRecord(delta, "displacement")
    assertSameAttributes(currentValues, displacement, "displacement")
    currentValues = Object.fromEntries(Object.entries(currentValues).map(([name, value]) => [
      name,
      value + displacement[name],
    ]))
    const constrained = advanceAttributes({
      values: currentValues,
      changeRates: zeroRates(currentValues),
      boundaries: attributeBounds,
      elapsedMs: 0,
    })
    currentValues = constrained.values
    currentRates = constrained.changeRates
    if (snapRecovery) {
      snapRecovery.values = Object.fromEntries(Object.entries(snapRecovery.values).map(([name, value]) => [
        name,
        snapRecovery.attributes.has(name)
          ? Math.max(attributeBounds[name]?.[0] ?? -Infinity,
              Math.min(attributeBounds[name]?.[1] ?? Infinity, value + displacement[name]))
          : value,
      ]))
      snapRecovery.changeRates = zeroRates(snapRecovery.values)
      snapRecovery.courseCursor = null
      snapRecovery.courseActive = false
    }
    actionCourseCursor = null
    actionCourseId = null
    actionCourseStartedAt = null
    actionCourseStartedAtIsServerTime = true
    actionCourseElapsedMs = 0
    actionCourseActive = false
    localSampledAtMs = nowMs
    return snapshot()
  }

  function receive(serverSample, {
    clientNowMs,
    serverMinusClientMs = null,
    threshold,
    reconcile = true,
    policy,
    recoverFromSnap = true,
    forceCourseRefresh = false,
    courseStartedAtIsServerTime = true,
    course,
    baseRates = {},
    boundaries = attributeBounds,
    actor,
    beforeClientCorrection,
    afterClientCorrection,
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
    if (clientNowMs < localSampledAtMs) {
      throw new RangeError("clientNowMs cannot precede the current logical state")
    }
    // Client authority owns the logical state and courses after initialization.
    if (reconcile && clientAuthoritativePolicy(policy)) {
      return {accepted: false, ignoredClientAuthoritativeSnapshot: true, state: sample(clientNowMs)}
    }
    if (reconcile && Object.keys(reconciledVectors).length > 0) {
      validateThresholds(threshold, Object.keys(reconciledVectors))
    }
    if (receivedSamples.has(serverSample.sampled_at_ms) ||
        (lastComparedServerAtMs !== null && serverSample.sampled_at_ms < lastComparedServerAtMs)) {
      return {
        accepted: false,
        state: snapshot(),
        serverSample: copyServerSample(lastServerSample),
      }
    }

    const previouslyPresented = sample(clientNowMs)
    const previouslySampled = snapshot(false)
    const incomingValues = finiteRecord(serverSample.values, "serverSample.values")
    assertSameAttributes(currentValues, incomingValues, "serverSample.values")
    const incomingRates = completeRates(incomingValues, serverSample.change_rates ?? {})
    const incomingCourseId = course === undefined ? actionCourseId : courseIdentity(course)
    const courseChanged = course !== undefined &&
      (incomingCourseId !== actionCourseId || forceCourseRefresh)

    const extrapolate = extrapolationConfig !== null &&
      (course === null || (course === undefined && actionCourseCursor === null))
    const serverSampleAgeMs = serverMinusClientMs === null
      ? extrapolate && lastServerSampleAtMs === serverSample.sampled_at_ms && lastServerSampleReceivedAtMs !== null
        ? Math.max(0, clientNowMs - lastServerSampleReceivedAtMs)
        : 0
      : Math.max(0, clientNowMs + serverMinusClientMs - serverSample.sampled_at_ms)
    const projectedServer = advanceAttributes({
      values: incomingValues,
      changeRates: incomingRates,
      boundaries: attributeBounds,
      elapsedMs: extrapolate ? Math.min(serverSampleAgeMs, extrapolationConfig.max_ms) : serverSampleAgeMs,
    })
    const predictionRates = extrapolate && serverSampleAgeMs >= extrapolationConfig.max_ms
      ? Object.fromEntries(Object.keys(incomingValues).map(name => [name, 0]))
      : projectedServer.changeRates
    const smoothCorrection = correctionConfig.mode === "smooth"
    let incomingTargets = smoothCorrection || extrapolate || policy !== undefined ? projectedServer.values : incomingValues
    const comparisonAt = serverMinusClientMs === null ? null : serverSample.sampled_at_ms - serverMinusClientMs
    const historicalValues = comparisonAt === null ? null : logicalAt(comparisonAt)
    let comparisonVectors = reconciledVectors
    if (policy === "server_authoritative") {
      const covered = new Set(Object.values(reconciledVectors).flat())
      const remaining = Object.keys(incomingValues).filter(name => !covered.has(name))
      if (remaining.length) {
        let name = "attributes"
        while (Object.hasOwn(comparisonVectors, name)) name += "_"
        comparisonVectors = {...comparisonVectors, [name]: remaining}
      }
    }
    // Compare the projected logical state, including the configured prediction
    // horizon, without applying presentation offsets.
    const projectedCourse = course && courseStartedAtIsServerTime &&
      (historicalValues || courseChanged || !reconcile)
      ? projectCourseSample(course, incomingValues, serverSample.sampled_at_ms,
        serverSampleAgeMs, baseRates, boundaries) : null
    const presentRemote = projectedCourse?.values ?? projectedServer.values
    const comparison = historicalValues ? {
      ...compareTemporal(historicalValues, incomingValues, comparisonVectors),
      present: compareTemporal(previouslySampled.values, presentRemote, comparisonVectors),
    } : null
    const decisions = comparison ? evaluateTemporal(comparison, threshold, policy) : {}
    let courseProjection = null
    if (projectedCourse &&
        (courseChanged || !reconcile || Object.values(decisions).includes("correct"))) {
      courseProjection = projectedCourse
      incomingTargets = courseProjection.values
    }
    if (course !== undefined && !courseChanged && incomingCourseId !== null &&
        serverMinusClientMs !== null && !courseProjection) {
      catchUpCourse(courseElapsedAt(course, clientNowMs, serverMinusClientMs, serverSample.sampled_at_ms))
    }
    const previousCourseCursor = actionCourseCursor
    const previousCourseActive = actionCourseActive
    const reconciliationState = courseChanged ? previouslySampled : snapshot(false)
    const vectorActionEntries = []
    const snappedAttributes = new Set()
    const thresholdSnappedAttributes = new Set()
    if (reconcile) {
      for (const [vector, members] of Object.entries(comparisonVectors)) {
        const divergence = comparison?.vectors[vector].divergence ?? null
        const action = !comparison ? "uncompared" : decisions[vector] === "correct"
          ? (smoothCorrection ? "correction" : "snap") : "preserve"
        vectorActionEntries.push([vector, {divergence, action}])
        if (action === "snap" || action === "correction") {
          members.forEach(attribute => {
            snappedAttributes.add(attribute)
            if (policy !== "server_authoritative") thresholdSnappedAttributes.add(attribute)
          })
        }
      }
    } else {
      Object.keys(currentValues).forEach(attribute => snappedAttributes.add(attribute))
    }
    let vectorActions = Object.fromEntries(vectorActionEntries)
    const correctionAttributes = smoothCorrection
      ? new Set([...snappedAttributes].filter(name => courseProjection
        ? Math.abs(incomingTargets[name] - reconciliationState.values[name]) > 1e-6
        : incomingTargets[name] !== reconciliationState.values[name]))
      : thresholdSnappedAttributes
    let correction = correctionAttributes.size > 0 ? {
      actor,
      effect: smoothCorrection ? "correction" : "snap",
      attributes: [...correctionAttributes],
      before: smoothCorrection ? previouslyPresented : reconciliationState,
      after: incomingTargets,
      ...(smoothCorrection ? {target: incomingTargets} : {}),
      threshold,
      elapsedMs: serverSampleAgeMs,
      vectorActions,
      serverSample,
    } : null
    if (correction && beforeClientCorrection?.(correction) === false) {
      snappedAttributes.clear()
      thresholdSnappedAttributes.clear()
      for (const [, action] of vectorActionEntries) {
        if (action.action === "snap" || action.action === "correction") action.action = "deferred"
      }
      vectorActions = Object.fromEntries(vectorActionEntries)
      correction = null
    }

    const correctionTargets = comparison
      ? (course ? incomingTargets : projectedServer.values) : incomingTargets
    const reconciledValues = Object.fromEntries(Object.entries(reconciliationState.values).map(([attribute, value]) => {
      return [attribute, snappedAttributes.has(attribute) ? correctionTargets[attribute] : value]
    }))

    let clientState
    if (courseChanged) {
      const elapsedMs = course === null || !courseStartedAtIsServerTime
        ? 0
        : courseElapsedAt(course, clientNowMs, serverMinusClientMs, serverSample.sampled_at_ms)
      installCourse(course, baseRates, boundaries, elapsedMs, courseStartedAtIsServerTime)
      currentValues = !comparison && policy === "server_authoritative" && course
        ? incomingTargets : reconciledValues
      if ((smoothCorrection || extrapolate) && course === null) {
        currentRates = Object.fromEntries(Object.entries(reconciliationState.changeRates).map(([name, rate]) => [
          name, snappedAttributes.has(name) ? (extrapolate ? predictionRates[name] : incomingRates[name]) : rate,
        ]))
      }
      if (snapRecovery && !courseProjection) {
        snapRecovery.courseCursor = actionCourseCursor
        snapRecovery.courseActive = actionCourseActive
      }
    } else {
      currentValues = reconciledValues
      if (!actionCourseCursor) {
        currentRates = Object.fromEntries(Object.entries(reconciliationState.changeRates).map(([name, rate]) => [
          name, (smoothCorrection || extrapolate) && snappedAttributes.has(name)
            ? (extrapolate ? predictionRates[name] : incomingRates[name]) : rate,
        ]))
      }
    }

    // The projected values belong to this cursor. Keep both together when
    // selecting the server course, including when only its phase changed.
    if (courseProjection && snappedAttributes.size > 0) {
      actionCourseCursor = courseProjection.cursor
      actionCourseId = course.id
      actionCourseStartedAt = course.started_at
      actionCourseStartedAtIsServerTime = true
      actionCourseElapsedMs = Math.max(0, serverSample.sampled_at_ms + serverSampleAgeMs - course.started_at)
      actionCourseActive = !courseProjection.completed
      currentRates = Object.fromEntries(Object.entries(currentRates).map(([name, rate]) => [
        name, snappedAttributes.has(name) ? courseProjection.changeRates[name] : rate,
      ]))
    }

    if (courseChanged || snappedAttributes.size > 0) {
      const bounded = advanceAttributes({
        values: currentValues,
        changeRates: currentRates,
        boundaries: attributeBounds,
        elapsedMs: 0,
      })
      currentValues = bounded.values
      currentRates = bounded.changeRates
    }

    if (extrapolate) {
      const remainingMs = Math.max(0, extrapolationConfig.max_ms - serverSampleAgeMs)
      for (const name of snappedAttributes) {
        if (remainingMs > 0 && currentRates[name] !== 0) {
          extrapolationDeadlines[name] = clientNowMs + remainingMs
        } else {
          delete extrapolationDeadlines[name]
        }
      }
    }

    if (recoverFromSnap && thresholdSnappedAttributes.size > 0 && serverSampleAgeMs > 0) {
      if (snapRecovery) {
        for (const attribute of thresholdSnappedAttributes) {
          if (snapRecovery.attributes.has(attribute)) continue
          snapRecovery.attributes.add(attribute)
          snapRecovery.values[attribute] = reconciliationState.values[attribute]
          snapRecovery.changeRates[attribute] = reconciliationState.changeRates[attribute]
        }
        if (!courseProjection) {
          snapRecovery.courseCursor = actionCourseCursor
          snapRecovery.courseActive = actionCourseActive
        }
        lastRecoverySnapSampleAtMs = Math.max(lastRecoverySnapSampleAtMs ?? -Infinity, serverSample.sampled_at_ms)
      } else if (lastRecoverySnapSampleAtMs === null ||
          serverSample.sampled_at_ms > lastRecoverySnapSampleAtMs) {
        snapRecovery = {
          attributes: new Set(thresholdSnappedAttributes),
          values: Object.fromEntries(Object.entries(reconciliationState.values)),
          changeRates: Object.fromEntries(Object.entries(reconciliationState.changeRates)),
          sampledAtMs: clientNowMs,
          expiresAtMs: clientNowMs + serverSampleAgeMs,
          courseCursor: courseProjection ? previousCourseCursor : actionCourseCursor,
          courseActive: courseProjection ? previousCourseActive : actionCourseActive,
        }
        lastRecoverySnapSampleAtMs = serverSample.sampled_at_ms
      }
    } else if (recoverFromSnap && thresholdSnappedAttributes.size > 0) {
      lastRecoverySnapSampleAtMs = Math.max(lastRecoverySnapSampleAtMs ?? -Infinity, serverSample.sampled_at_ms)
    }
    if (smoothCorrection) preservePresentation(previouslyPresented)
    clientState = snapshot()
    if (correction) afterClientCorrection?.({...correction, after: clientState})

    localSampledAtMs = clientNowMs
    rememberLogical()
    receivedSamples.add(serverSample.sampled_at_ms)
    if (receivedSamples.size > 1024) receivedSamples.delete(receivedSamples.values().next().value)
    if (comparison) lastComparedServerAtMs = serverSample.sampled_at_ms
    if (lastServerSampleAtMs === null || serverSample.sampled_at_ms >= lastServerSampleAtMs) {
      if (lastServerSampleAtMs !== serverSample.sampled_at_ms || lastServerSampleReceivedAtMs === null) {
        lastServerSampleReceivedAtMs = clientNowMs
      }
      lastServerSampleAtMs = serverSample.sampled_at_ms
      lastServerSample = {
        sampled_at_ms: serverSample.sampled_at_ms,
        values: incomingValues,
        change_rates: incomingRates,
        course: course ?? null,
      }
    }

    return {
      accepted: true,
      state: snapshot(),
      projectedServerValues: projectedServer.values,
      vectorActions,
      comparison,
      historicalValues,
      serverSample: copyServerSample(lastServerSample),
    }
  }

  function latestServerSample() {
    return lastServerSample === null ? null : copyServerSample(lastServerSample)
  }

  function observeServerSample(serverSample, course = null) {
    if (!serverSample || typeof serverSample !== "object" || Array.isArray(serverSample)) {
      throw new TypeError("serverSample must be a map")
    }
    if (!Number.isFinite(serverSample.sampled_at_ms)) {
      throw new TypeError("serverSample.sampled_at_ms must be a finite number")
    }
    const incomingValues = finiteRecord(serverSample.values, "serverSample.values")
    assertSameAttributes(currentValues, incomingValues, "serverSample.values")
    const incomingRates = completeRates(incomingValues, serverSample.change_rates ?? {})

    if (lastServerSampleAtMs === null || serverSample.sampled_at_ms >= lastServerSampleAtMs) {
      if (lastServerSampleAtMs !== serverSample.sampled_at_ms) lastServerSampleReceivedAtMs = null
      lastServerSampleAtMs = serverSample.sampled_at_ms
      lastServerSample = {
        sampled_at_ms: serverSample.sampled_at_ms,
        values: incomingValues,
        change_rates: incomingRates,
        course,
      }
    }

    return latestServerSample()
  }

  return {
    sample,
    reportSample,
    setChangeRates,
    startCourse,
    applyDisplacement,
    receive,
    observeServerSample,
    latestServerSample,
    setServerClockOffset,
  }
}

function validSession(session) {
  return typeof session === "string" && /^[0-9a-f]{24}$/.test(session)
}

function parseActorSerial(serial) {
  if (typeof serial !== "string") return null
  const match = /^([01]):([0-9a-f]{24}):([1-9][0-9]{0,15})$/.exec(serial)
  if (!match) return null
  const counter = Number(match[3])
  return Number.isSafeInteger(counter) ? {origin: Number(match[1]), session: match[2], counter} : null
}

function newActorSession() {
  if (!globalThis.crypto?.getRandomValues) throw new Error("LushView actor creation requires Web Crypto")
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

/** Attach named actor runtimes to pushed LiveView samples without a DOM dependency. */
export function createActorAdapter({onState, thresholdForActor} = {}) {
  const actors = new Map()
  // Only live control references and two origin counters are retained.
  const controlDependents = new Map()
  let serverSession = null
  let clientSession = null
  let serverCounter = 0
  let clientCounter = 0
  if (thresholdForActor !== undefined && typeof thresholdForActor !== "function") {
    throw new TypeError("thresholdForActor must be a function")
  }

  function controlActors(control) {
    return new Set([
      ...control.inputs.map(input => input.actor),
      ...(Array.isArray(control.courses) ? control.courses.map(course => course?.actor) : []),
    ].filter(actor => typeof actor === "string" && actor.length > 0))
  }

  function indexControl(owner, name, control) {
    for (const actor of controlActors(control)) {
      let owners = controlDependents.get(actor)
      if (!owners) controlDependents.set(actor, owners = new Map())
      let names = owners.get(owner)
      if (!names) owners.set(owner, names = new Set())
      names.add(name)
    }
  }

  function unindexControl(owner, name, control) {
    for (const actor of controlActors(control)) {
      const owners = controlDependents.get(actor)
      const names = owners?.get(owner)
      if (!names) continue
      names.delete(name)
      if (!names.size) owners.delete(owner)
      if (!owners.size) controlDependents.delete(actor)
    }
  }

  function replaceControls(actor, entry, controls) {
    const next = updatedControlRecord(entry.controls, controls, actor, entry.serial)
    for (const [name, control] of Object.entries(entry.controls)) unindexControl(actor, name, control)
    entry.controls = next
    for (const [name, control] of Object.entries(next)) indexControl(actor, name, control)
  }

  function reset(session = null) {
    if (session !== null && !validSession(session)) throw new TypeError("invalid actor session")
    actors.clear()
    controlDependents.clear()
    serverSession = session
    clientSession = null
    serverCounter = 0
    clientCounter = 0
  }

  function allocateClientSerial() {
    if (!clientSession) clientSession = newActorSession()
    if (clientCounter >= Number.MAX_SAFE_INTEGER) throw new RangeError("actor serial counter exhausted")
    return `1:${clientSession}:${++clientCounter}`
  }

  function warnConflict(actor) {
    console.warn(`LushView rejected creation of actor ${JSON.stringify(actor)} because that ID is already in use`)
  }

  function attachActor(actor, config) {
    if (typeof actor !== "string" || actor.length === 0) {
      throw new TypeError("actor name must be a nonempty string")
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new TypeError("actor config must be a map")
    }
    if (actors.has(actor)) {
      warnConflict(actor)
      return null
    }
    const serial = config.serial ?? allocateClientSerial()
    if (!parseActorSerial(serial)) throw new TypeError("invalid actor serial")
    const reconciliation = config.reconciliation ?? null
    const correction = normalizeCorrection(config.correction)
    const extrapolation = normalizeExtrapolation(config.extrapolation)
    const runtime = createActorRuntime({
      values: config.values ?? config.initialValues,
      changeRates: config.change_rates ?? config.changeRates ?? {},
      boundaries: config.boundaries ?? {},
      vectors: config.vectors ?? {},
      correction,
      extrapolation,
      sampledAtMs: config.sampled_at_ms ?? config.sampledAtMs ?? 0,
    })
    const entry = {
      runtime,
      serial,
      reconciliation,
      correction,
      extrapolation,
      attributes: Object.keys(config.values ?? config.initialValues),
      baseChangeRates: completeRates(
        finiteRecord(config.values ?? config.initialValues, "actor config values"),
        config.base_change_rates ?? config.baseChangeRates ?? config.change_rates ?? config.changeRates ?? {},
      ),
      changeRateBases: config.change_rate_bases ?? config.changeRateBases ?? {},
      boundaries: boundaryRecord(config.boundaries ?? {}),
      boundaryPolicies: boundaryPolicyRecord(config.boundary_policies ?? {}, config.values ?? config.initialValues),
      vectors: vectorRecord(config.vectors ?? {}, finiteRecord(config.values ?? config.initialValues, "actor config values")),
      controls: controlRecord(config.controls ?? {}, actor, serial),
      contributions: new Map(),
      courseId: null,
      courseOrigin: null,
    }
    actors.set(actor, entry)
    for (const [name, control] of Object.entries(entry.controls)) indexControl(actor, name, control)
    return runtime
  }

  // Lifecycle operations only change logical state. Rendering remains owned by the caller.
  function createActor(actor, config, {nowMs = performance.now()} = {}) {
    if (typeof actor !== "string" || !actor.length || actor === "__lush__") {
      throw new TypeError("actor ID must be a nonempty string other than __lush__")
    }
    if (actors.has(actor)) {
      warnConflict(actor)
      return {accepted: false, reason: "actor_exists"}
    }
    if (!config || typeof config !== "object" || Array.isArray(config) ||
        (config.attributes !== undefined && (!config.attributes || typeof config.attributes !== "object" || Array.isArray(config.attributes)))) {
      throw new TypeError("actor config must be a map with an attributes map")
    }
    const attributes = Object.entries(config.attributes ?? {})
    const values = Object.fromEntries(attributes.map(([name, attr]) => [name, attr.value]))
    const rates = Object.fromEntries(attributes.map(([name, attr]) => [name, attr.change_rate ?? 0]))
    const bases = Object.fromEntries(attributes.filter(([, attr]) => attr.change_rate_base != null)
      .map(([name, attr]) => [name, attr.change_rate_base]))
    const bounds = Object.fromEntries(attributes.filter(([, attr]) => attr.boundaries != null)
      .map(([name, attr]) => [name, attr.boundaries]))
    const policies = Object.fromEntries(attributes.filter(([, attr]) => attr.on_boundary != null)
      .map(([name, attr]) => [name, attr.on_boundary]))
    const vectors = Object.fromEntries(Object.entries(config.vectors ?? {}).map(([name, members]) => [name, [...members]]))
    const serial = allocateClientSerial()
    const runtime = attachActor(actor, {values, changeRates: rates, changeRateBases: bases,
      boundaries: bounds, boundary_policies: policies, vectors, sampledAtMs: nowMs, reconciliation: config.reconciliation, serial})
    try {
      if (config.initial_course) {
        const state = runtime.startCourse({...config.initial_course, boundary_policies: policies},
          {nowMs, baseRates: bases, boundaries: bounds})
        const entry = actors.get(actor)
        entry.courseId = config.initial_course.id
        entry.courseOrigin = state.courseOrigin
      }
    } catch (error) {
      removeActor(actor, serial)
      throw error
    }
    const state = runtime.sample(nowMs)
    if (typeof onState === "function") onState(actor, state, {accepted: true, created: true})
    return {accepted: true, state, serial}
  }

  function removeActor(actor, serial = actors.get(actor)?.serial) {
    if (typeof actor !== "string" || !actor.length || !parseActorSerial(serial)) return false
    const entry = actors.get(actor)
    if (!entry || serial !== entry.serial) return false
    for (const [name, control] of Object.entries(entry.controls)) unindexControl(actor, name, control)
    actors.delete(actor)

    // Visit only controls that actually reference this actor. A shared control retains
    // its other inputs, courses and contributions.
    const dependents = controlDependents.get(actor)
    if (dependents) {
      for (const [owner, names] of [...dependents]) {
        const other = actors.get(owner)
        if (!other) continue
        for (const name of [...names]) {
          const control = other.controls[name]
          unindexControl(owner, name, control)
          const inputs = control.inputs.filter(input => input.actor !== actor)
          const courses = Array.isArray(control.courses)
            ? control.courses.filter(course => course?.actor !== actor)
            : control.courses
          const next = {...control, inputs, ...(courses === undefined ? {} : {courses}),
            revision: (control.revision ?? 0) + 1}
          other.controls[name] = next
          indexControl(owner, name, next)
        }
      }
    }
    return true
  }

  function updateActorControls({actor, serial, controls, control_inputs} = {}) {
    const entry = actors.get(actor)
    if (!entry || entry.serial !== serial) return false
    if (controls !== undefined) replaceControls(actor, entry, controls)
    if (control_inputs !== undefined) entry.contributions = contributionRecord(control_inputs, entry)
    return true
  }

  function acceptsSerial(actor, serial, created = false) {
    if (typeof actor !== "string" || !actor.length) return false
    const parsed = parseActorSerial(serial)
    if (!parsed) return false
    if (!created) return actors.get(actor)?.serial === serial
    // Server creation events are ordered within the initialized server session.
    return parsed.origin === 0 && parsed.session === serverSession && parsed.counter > serverCounter
  }

  function receiveSnapshot(snapshot, {
    clientNowMs = performance.now(),
    serverMinusClientMs = null,
    threshold,
    beforeClientCorrection,
    afterClientCorrection,
  } = {}) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new TypeError("actor snapshot must be a map")
    }
    const actor = snapshot.actor
    if (typeof actor !== "string" || actor.length === 0) {
      throw new TypeError("actor snapshot must include a nonempty actor name")
    }
    if (!Number.isFinite(clientNowMs)) throw new TypeError("clientNowMs must be a finite number")
    const serial = snapshot.serial
    let entry = actors.get(actor)
    if (!acceptsSerial(actor, serial, snapshot.created === true)) return {accepted: false, state: null}
    if (snapshot.created === true) {
      // Consume even a conflicting creation so a replay cannot introduce it later.
      serverCounter = parseActorSerial(serial).counter
      if (entry) {
        warnConflict(actor)
        return {accepted: false, reason: "actor_exists", state: null}
      }
    }
    // Use the actor's established policy. Server snapshots cannot change it
    // or supply values, rates, or courses for an existing client-owned actor.
    if (entry && clientAuthoritativePolicy(entry.reconciliation)) {
      return {
        accepted: false,
        ignoredClientAuthoritativeSnapshot: true,
        initial: false,
        state: entry.runtime.sample(clientNowMs),
      }
    }
    const reconciliation = snapshot.reconciliation ?? entry?.reconciliation ?? null
    const sameCourseId = entry?.courseId && snapshot.course?.id === entry.courseId
    const originChanged = sameCourseId && snapshot.course?.origin && entry.courseOrigin &&
      !sameNumericRecord(snapshot.course.origin, entry.courseOrigin)
    const refreshFurthestCourse = sameCourseId && originChanged &&
      furthestProgressPolicy(snapshot.reconciliation ?? entry.reconciliation)
    const serverWonFurthestProgress = snapshot.furthest_progress_winner === "server" &&
      furthestProgressPolicy(reconciliation) && snapshot.course?.id !== entry?.courseId
    const receivedCourse = serverWonFurthestProgress && snapshot.course && serverMinusClientMs === null
      ? {
          ...snapshot.course,
          started_at: clientNowMs,
        }
      : snapshot.course ?? null
    const policy = reconciliation && typeof reconciliation === "object" ? reconciliation.policy : reconciliation
    const effectivePolicy = clientReconciliationPolicy(reconciliation) ? policy : "server_authoritative"
    const thresholdValue = threshold ?? thresholdForActor?.(actor, snapshot) ??
      (effectivePolicy === "server_authoritative" || effectivePolicy === "client_authoritative" ? 0 :
        reconciliationThresholds(snapshot, reconciliation, entry?.changeRateBases, entry?.vectors))
    const usesClientResponsivePolicy = clientResponsivePolicy(reconciliation)

    let activeEntry = entry
    let initial = false
    if (!activeEntry) {
      const initialValues = finiteRecord(snapshot.values, "actor snapshot values")
      const initialRates = completeRates(initialValues, snapshot.change_rates ?? {})
      const initialElapsedMs = serverMinusClientMs === null
        ? 0
        : Math.max(0, clientNowMs + serverMinusClientMs - snapshot.sampled_at_ms)
      const initialProjectionMs = snapshot.course || !snapshot.extrapolation
        ? initialElapsedMs
        : Math.min(initialElapsedMs, normalizeExtrapolation(snapshot.extrapolation).max_ms)
      const projected = advanceAttributes({
        values: initialValues,
        changeRates: initialRates,
        boundaries: snapshot.boundaries ?? {},
        elapsedMs: initialProjectionMs,
      })
      attachActor(actor, {
        values: projected.values,
        changeRates: projected.changeRates,
        changeRateBases: snapshot.change_rate_bases ?? {},
        boundaries: snapshot.boundaries ?? {},
        boundary_policies: snapshot.boundary_policies ?? {},
        vectors: snapshot.vectors ?? {},
        sampledAtMs: clientNowMs,
        reconciliation,
        correction: snapshot.correction,
        extrapolation: snapshot.extrapolation,
        serial,
        controls: snapshot.controls ?? {},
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
      // Initial attachment installs the supplied state and prediction horizon.
      reconcile: !initial && !refreshFurthestCourse && !serverWonFurthestProgress,
      policy: effectivePolicy,
      recoverFromSnap: usesClientResponsivePolicy && !refreshFurthestCourse && !serverWonFurthestProgress,
      forceCourseRefresh: refreshFurthestCourse,
      course: receivedCourse,
      courseStartedAtIsServerTime: !serverWonFurthestProgress || serverMinusClientMs !== null,
      baseRates: optionalFiniteRecord(snapshot.change_rate_bases ?? activeEntry.changeRateBases, "change_rate_bases"),
      boundaries: snapshot.boundaries ?? {},
      actor,
      beforeClientCorrection,
      afterClientCorrection,
    })
    activeEntry.reconciliation = reconciliation

    const enriched = {...result, initial}
    if (sameCourseId && !refreshFurthestCourse && entry.correction.mode !== "smooth" &&
        result.accepted && !Object.values(result.vectorActions ?? {}).some(
          action => action.action === "snap" || action.action === "correction")) {
      if (snapshot.controls !== undefined) replaceControls(actor, entry, snapshot.controls)
      if (snapshot.control_inputs !== undefined) entry.contributions = contributionRecord(snapshot.control_inputs, entry)
      return {...enriched, accepted: false, ignoredCourseSnapshot: true}
    }
    if (result.accepted) {
      activeEntry.courseId = snapshot.course?.id ?? null
      activeEntry.courseOrigin = snapshot.course?.origin ?? null
      activeEntry.attributes = Object.keys(snapshot.values)
      if (snapshot.controls !== undefined) replaceControls(actor, activeEntry, snapshot.controls)
      if (snapshot.vectors !== undefined) {
        activeEntry.vectors = vectorRecord(snapshot.vectors, finiteRecord(snapshot.values, "actor snapshot values"))
      }
      if (snapshot.change_rate_bases !== undefined) {
        activeEntry.changeRateBases = optionalFiniteRecord(snapshot.change_rate_bases, "change_rate_bases")
      }
      if (snapshot.boundaries !== undefined) activeEntry.boundaries = boundaryRecord(snapshot.boundaries)
      if (snapshot.boundary_policies !== undefined) {
        activeEntry.boundaryPolicies = boundaryPolicyRecord(snapshot.boundary_policies, snapshot.values)
      }
      if (snapshot.control_inputs !== undefined) {
        activeEntry.contributions = contributionRecord(snapshot.control_inputs, activeEntry)
      }
      const sampleRates = completeRates(finiteRecord(snapshot.values, "actor snapshot values"), snapshot.change_rates ?? {})
      const uncontrolledRates = snapshot.uncontrolled_change_rates ?? snapshot.base_change_rates
      if (uncontrolledRates !== undefined) {
        activeEntry.baseChangeRates = completeRates(
          finiteRecord(snapshot.values, "actor snapshot values"), uncontrolledRates,
        )
      } else {
        const contributionRates = controlRates(activeEntry)
        activeEntry.baseChangeRates = Object.fromEntries(activeEntry.attributes.map(name => [
          name, sampleRates[name] - (contributionRates[name] ?? 0),
        ]))
      }
    }
    if (result.accepted && typeof onState === "function") {
      onState(actor, result.state, enriched)
    }
    return enriched
  }

  function getState(actor, nowMs = performance.now()) {
    return actors.get(actor)?.runtime.sample(nowMs) ?? null
  }

  function getCourseCheckpoint(actor, nowMs = performance.now()) {
    const entry = actors.get(actor)
    if (!entry || !furthestProgressPolicy(entry.reconciliation)) return null
    const state = entry.runtime.sample(nowMs)
    if (!state.courseId || !state.courseProgress) return null
    return {
      id: state.courseId,
      progress: state.courseProgress,
    }
  }

  function reportSample(actor, nowMs = performance.now()) {
    return actors.get(actor)?.runtime.reportSample(nowMs) ?? null
  }

  function getControls(actor) {
    const controls = actors.get(actor)?.controls
    return controls ? Object.fromEntries(Object.entries(controls)) : null
  }

  function getVectors(actor) {
    const vectors = actors.get(actor)?.vectors
    return vectors ? Object.fromEntries(Object.entries(vectors).map(([name, members]) => [name, [...members]])) : null
  }

  function getBoundaries(actor) {
    const boundaries = actors.get(actor)?.boundaries
    return boundaries ? Object.fromEntries(Object.entries(boundaries).map(([name, pair]) => [name, [...pair]])) : null
  }

  function getChangeRateBases(actor) {
    const bases = actors.get(actor)?.changeRateBases
    return bases ? Object.fromEntries(Object.entries(bases)) : null
  }

  function startCourse(actor, definition, {
    nowMs = performance.now(),
    startedAtMs = nowMs,
    serverMinusClientMs = null,
  } = {}) {
    const entry = actors.get(actor)
    if (!entry) return {accepted: false, state: null}
    const state = entry.runtime.startCourse({...definition, boundary_policies: entry.boundaryPolicies}, {
      nowMs,
      startedAtMs,
      serverMinusClientMs,
      baseRates: entry.changeRateBases,
      boundaries: entry.boundaries,
    })
    entry.courseId = definition.id
    entry.courseOrigin = state.courseOrigin
    if (typeof onState === "function") onState(actor, state, {accepted: true, course: definition})
    return {accepted: true, state}
  }

  function applyDisplacement(actor, delta, nowMs = performance.now()) {
    const entry = actors.get(actor)
    if (!entry) return {accepted: false, state: null}
    const state = entry.runtime.applyDisplacement(delta, nowMs)
    entry.courseId = null
    entry.courseOrigin = null
    if (typeof onState === "function") onState(actor, state, {accepted: true, displacement: delta})
    return {accepted: true, state}
  }

  function applyControlInput(actor, control, input, nowMs = performance.now()) {
    const entry = actors.get(actor)
    const configured = entry?.controls?.[control]
    if (!entry || !configured || configured.enabled === false || !validInputBinding(configured, actor, input, entry.serial)) {
      return {accepted: false, state: entry?.runtime.sample(nowMs) ?? null}
    }

    if (input.kind === "attribute" && Object.hasOwn(input, "delta")) {
      if (Object.hasOwn(input, "change_rate")) throw new TypeError("input cannot include both delta and change_rate")
      const delta = finiteScalar(input.delta, "input.delta")
      const key = `attribute:${input.name}`
      const contributors = entry.contributions.get(key)
      contributors?.delete(control)
      if (contributors?.size === 0) entry.contributions.delete(key)
      const displacement = Object.fromEntries(entry.attributes.map(name => [name, name === input.name ? delta : 0]))
      entry.runtime.applyDisplacement(displacement, nowMs)
      const clientAuthoritative = clientAuthoritativePolicy(entry.reconciliation)
      const state = entry.runtime.setChangeRates(effectiveRates(entry), nowMs, {
        cancelCourse: clientAuthoritative,
      })
      entry.courseId = null
      entry.courseOrigin = null
      if (typeof onState === "function") onState(actor, state, {accepted: true, control, input})
      return {accepted: true, state}
    }

    const key = `${input.kind}:${input.name}`
    if (input.kind === "attribute" && hasConflictingContribution(entry, control, key)) {
      return {accepted: false, state: entry.runtime.sample(nowMs)}
    }
    if (input.kind === "vector" && hasConflictingVectorContribution(entry, control, input.name)) {
      return {accepted: false, state: entry.runtime.sample(nowMs)}
    }

    const contribution = input.kind === "vector"
      ? normalizeFractions(input.fractions, entry.vectors[input.name])
      : finiteScalar(input.change_rate, `input.change_rate`)
    let contributors = entry.contributions.get(key)
    if (!contributors) {
      contributors = new Map()
      entry.contributions.set(key, contributors)
    }
    contributors.set(control, contribution)

    const clientAuthoritative = clientAuthoritativePolicy(entry.reconciliation)
    const state = entry.runtime.setChangeRates(effectiveRates(entry), nowMs, {
      cancelCourse: clientAuthoritative,
    })
    if (clientAuthoritative) {
      entry.courseId = null
      entry.courseOrigin = null
    }
    if (typeof onState === "function") onState(actor, state, {accepted: true, control, input})
    return {accepted: true, state}
  }

  function setServerClockOffset(serverMinusClientMs, clientNowMs = performance.now()) {
    if (serverMinusClientMs !== null && !Number.isFinite(serverMinusClientMs)) {
      throw new TypeError("serverMinusClientMs must be finite or null")
    }
    if (!Number.isFinite(clientNowMs)) throw new TypeError("clientNowMs must be finite")
    const states = []
    for (const [actor, entry] of actors) {
      const state = entry.runtime.setServerClockOffset(serverMinusClientMs, clientNowMs)
      states.push({actor, state})
      if (typeof onState === "function") {
        onState(actor, state, {accepted: true, clockSynchronized: true})
      }
    }
    return states
  }

  function latestServerSample(actor) {
    return actors.get(actor)?.runtime.latestServerSample() ?? null
  }

  function listActors() {
    return [...actors.keys()]
  }

  return {
    attachActor,
    reset,
    getControlDependents: actor => [...(controlDependents.get(actor) ?? [])]
      .map(([owner, names]) => ({actor: owner, names: [...names]})),
    getControl: (actor, name) => {
      const controls = actors.get(actor)?.controls
      return controls && Object.hasOwn(controls, name) ? controls[name] : null
    },
    createActor,
    removeActor,
    updateActorControls,
    acceptsSerial,
    getSerial: actor => actors.get(actor)?.serial ?? null,
    receiveSnapshot,
    getState,
    getCourseCheckpoint,
    reportSample,
    getControls,
    getVectors,
    getBoundaries,
    getChangeRateBases,
    startCourse,
    applyDisplacement,
    applyControlInput,
    setServerClockOffset,
    latestServerSample,
    listActors,
  }
}

function updatedControlRecord(previous, value, actor, serial) {
  const next = controlRecord(value, actor, serial)
  for (const [name, control] of Object.entries(previous)) {
    if (next[name] && (control.revision ?? 0) > (next[name].revision ?? 0)) next[name] = control
  }
  return next
}

function controlRecord(value, ownerActor, ownerSerial = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("controls must be a map")
  }
  const controls = []
  for (const [name, control] of Object.entries(value)) {
    if (!control || typeof control !== "object" || Array.isArray(control) ||
        (control.inputs !== undefined && !Array.isArray(control.inputs)) ||
        (control.inputs === undefined && control.type !== "trigger")) {
      throw new TypeError(`controls.${name} must include a valid inputs list`)
    }
    const inputs = (control.inputs ?? []).map(binding => {
      if (!binding || typeof binding !== "object" ||
          typeof binding.actor !== "string" ||
          !["vector", "attribute"].includes(binding.kind) ||
          typeof binding.name !== "string") {
        throw new TypeError(`controls.${name}.inputs must contain actor/kind/name bindings`)
      }
      return {actor: binding.actor, kind: binding.kind, name: binding.name,
        serial: binding.serial ?? (binding.actor === ownerActor ? ownerSerial : null)}
    })
    controls.push([name, {
      type: control.type,
      enabled: control.enabled !== false,
      resume_held_keys: control.resume_held_keys !== false,
      inputs,
      ...(Object.hasOwn(control, "button_set") ? {button_set: control.button_set} : {}),
      ...(Object.hasOwn(control, "courses") ? {courses: control.courses} : {}),
      ...(Object.hasOwn(control, "input_index") ? {input_index: control.input_index} : {}),
      ...(Object.hasOwn(control, "revision") ? {revision: control.revision} : {}),
      ...(Object.hasOwn(control, "course_id_prefix") ? {course_id_prefix: control.course_id_prefix} : {}),
      ...(Object.hasOwn(control, "mode") ? {mode: control.mode} : {}),
      ownerActor,
    }])
  }
  return Object.fromEntries(controls)
}

function contributionRecord(value, entry) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("control_inputs must be a map")
  }
  const contributions = new Map()
  for (const [control, inputs] of Object.entries(value)) {
    if (!Array.isArray(inputs)) throw new TypeError(`control_inputs.${control} must be a list`)
    for (const input of inputs) {
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          !["vector", "attribute"].includes(input.kind) || typeof input.name !== "string") {
        throw new TypeError(`control_inputs.${control} contains an invalid input`)
      }
      const key = `${input.kind}:${input.name}`
      let contributors = contributions.get(key)
      if (!contributors) {
        contributors = new Map()
        contributions.set(key, contributors)
      }
      if (input.kind === "vector") {
        contributors.set(control, normalizeFractions(input.fractions ?? {}, entry.vectors[input.name]))
      } else {
        contributors.set(control, finiteScalar(input.change_rate, `control_inputs.${control}.change_rate`))
      }
    }
  }
  return contributions
}

function validInputBinding(control, actor, input, serial) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  return control.inputs.some(binding =>
    binding.actor === actor && binding.serial === serial && binding.kind === input.kind && binding.name === input.name)
}

function finiteScalar(value, label) {
  if (!Number.isFinite(value)) throw new TypeError(`${label} must be a finite number`)
  return value
}

function normalizeCorrection(value) {
  if (value === undefined || value === null || value === "snap") return {mode: "snap"}
  if (value === "smooth") return {mode: "smooth", time_constant_ms: 100}
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("correction must be a mode or a map")
  }
  if (Object.keys(value).some(key => !["mode", "time_constant_ms"].includes(key))) {
    throw new TypeError("correction contains an unknown option")
  }
  if (value.mode === "snap" && !Object.hasOwn(value, "time_constant_ms")) return {mode: "snap"}
  if (value.mode !== "smooth") throw new TypeError("correction.mode must be snap or smooth")
  const timeConstant = value.time_constant_ms === undefined ? 100 : value.time_constant_ms
  if (!Number.isFinite(timeConstant) || timeConstant <= 0) {
    throw new TypeError("correction.time_constant_ms must be a positive finite number")
  }
  return {mode: "smooth", time_constant_ms: timeConstant}
}

function normalizeExtrapolation(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 ||
      !Object.hasOwn(value, "max_ms") || !Number.isFinite(value.max_ms) || value.max_ms <= 0) {
    throw new TypeError("extrapolation must contain a positive finite max_ms")
  }
  return {max_ms: value.max_ms}
}

function normalizeFractions(fractions, members) {
  if (!fractions || typeof fractions !== "object" || Array.isArray(fractions)) {
    throw new TypeError("input.fractions must be a map of finite numbers")
  }
  if (!members) throw new TypeError("input vector must be declared in actor config")
  const normalized = Object.fromEntries(members.map(member => [member, 0]))
  for (const [name, fraction] of Object.entries(fractions)) {
    if (!Object.hasOwn(normalized, name)) throw new TypeError(`input.fractions contains unknown vector member ${JSON.stringify(name)}`)
    normalized[name] = finiteScalar(fraction, `input.fractions.${name}`)
  }
  return normalized
}

function hasConflictingContribution(entry, control, key) {
  const [kind, name] = key.split(":", 2)
  for (const [candidateKey, contributors] of entry.contributions) {
    if (!contributors.size) continue
    const [candidateKind, candidateName] = candidateKey.split(":", 2)
    if (candidateKey === key && [...contributors.keys()].some(name => name !== control)) return true
    if (candidateKind === "vector" && entry.vectors[candidateName]?.includes(name)) return true
    if (kind === "vector" && candidateKind === "attribute" && entry.vectors[name]?.includes(candidateName)) return true
  }
  return false
}

function hasConflictingVectorContribution(entry, _control, vector) {
  for (const [key, contributors] of entry.contributions) {
    if (!contributors.size) continue
    const [kind, name] = key.split(":", 2)
    if (kind === "attribute" && entry.vectors[vector].includes(name)) return true
    if (kind === "vector" && name !== vector &&
        entry.vectors[name]?.some(member => entry.vectors[vector].includes(member))) return true
  }
  return false
}

function effectiveRates(entry) {
  const rates = completeRates(
    Object.fromEntries(entry.attributes.map(name => [name, 0])),
    entry.baseChangeRates,
  )
  const contributions = controlRates(entry)
  for (const name of entry.attributes) rates[name] += contributions[name] ?? 0
  return rates
}

function controlRates(entry) {
  const rates = Object.fromEntries(entry.attributes.map(name => [name, 0]))
  for (const [key, contributors] of entry.contributions) {
    const [kind, name] = key.split(":", 2)
    if (kind === "attribute") {
      rates[name] = contributors.values().next().value
      continue
    }
    const members = entry.vectors[name]
    const combined = Object.fromEntries(members.map(member => [member, 0]))
    for (const fractions of contributors.values()) {
      for (const member of members) combined[member] += fractions[member]
    }
    const magnitude = Math.hypot(...members.map(member => combined[member]))
    const divisor = magnitude > 1 ? magnitude : 1
    for (const member of members) {
      const base = entry.changeRateBases[member]
      if (!Number.isFinite(base) || base <= 0) {
        throw new TypeError(`change_rate_bases.${member} must be a positive finite number for control input`)
      }
      rates[member] = combined[member] / divisor * base
    }
  }
  return rates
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

function optionalFiniteRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a map of finite numbers`)
  }

  const entries = Object.entries(value).filter(([, number]) => number !== null)
  for (const [name, number] of entries) {
    if (!Number.isFinite(number)) {
      throw new TypeError(`${label}.${name} must be finite or null`)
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

function zeroRates(values) {
  return Object.fromEntries(Object.keys(values).map(name => [name, 0]))
}

function completeRates(values, rates) {
  const providedRates = finiteRecord(rates, "changeRates")
  assertSameAttributes(values, providedRates, "changeRates", {allowMissing: true})
  return Object.fromEntries(Object.keys(values).map(name => [name, Object.hasOwn(providedRates, name) ? providedRates[name] : 0]))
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

function furthestProgressPolicy(reconciliation) {
  const policy = reconciliation && typeof reconciliation === "object"
    ? reconciliation.policy
    : reconciliation
  return policy === "furthest_progress"
}

function sameNumericRecord(left, right) {
  if (!left || typeof left !== "object" || Array.isArray(left) ||
      !right || typeof right !== "object" || Array.isArray(right)) return false
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] &&
      Number.isFinite(left[key]) && left[key] === right[key])
}

function clientReconciliationPolicy(reconciliation) {
  const policy = reconciliation && typeof reconciliation === "object"
    ? reconciliation.policy
    : reconciliation
  return policy === "client_responsive" || policy === "client_authoritative" ||
    policy === "furthest_progress"
}

function clientAuthoritativePolicy(reconciliation) {
  const policy = reconciliation && typeof reconciliation === "object"
    ? reconciliation.policy
    : reconciliation
  return policy === "client_authoritative"
}

function clientResponsivePolicy(reconciliation) {
  const policy = reconciliation && typeof reconciliation === "object"
    ? reconciliation.policy
    : reconciliation
  return policy === "client_responsive" || policy === "furthest_progress"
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

function reconciliationThresholds(snapshot, reconciliation, configuredBases = {}, configuredVectors = {}) {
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
  const vectors = vectorRecord(snapshot.vectors ?? configuredVectors, values)
  const bases = optionalFiniteRecord(snapshot.change_rate_bases ?? configuredBases, "change_rate_bases")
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
