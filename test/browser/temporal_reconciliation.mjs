import assert from "node:assert/strict"
import {createActorAdapter, createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"
import {advanceActionCourse, startActionCourse} from "../../priv/static/assets/js/lush_action_course.js"

const make = (correction) => createActorRuntime({
  values: {x: 0}, changeRates: {x: 10}, vectors: {position: ["x"]},
  sampledAtMs: 0, correction,
})
const receive = (runtime, x, time = 500, now = 1000, threshold = 1) =>
  runtime.receive({sampled_at_ms: time, values: {x}, change_rates: {x: 10}}, {
    clientNowMs: now, serverMinusClientMs: 0, threshold, recoverFromSnap: false,
  })

// A locally started cyclic course reaches the server one network delay later.
// Once reconciled, its position and cursor must follow the same timeline.
for (const correction of [undefined, "smooth"]) {
  const origin = {x: 339.88200439453146, y: 150}
  const boundaries = {x: [40, 360], y: [150, 150]}
  const baseRates = {x: 180, y: 180}
  const step = factors => ({completion: "all", actions: [{attribute: "x", factors}]})
  const course = {id: "cycle", origin, started_at: 525, repeat: true, steps: [
    step({target: 360, base_rate: 1}),
    step({target: 360, milliseconds: 350}),
    step({target: 40, base_rate: 1}),
    step({target: 40, milliseconds: 350}),
    step({target: 360, base_rate: 1}),
  ]}
  const adapter = createActorAdapter()
  adapter.attachActor("ball", {values: origin, boundaries, changeRateBases: baseRates, correction,
    vectors: {position: ["x", "y"]}, reconciliation: "furthest_progress"})
  const serial = adapter.getSerial("ball")
  adapter.startCourse("ball", course, {nowMs: 0, startedAtMs: 0, serverMinusClientMs: 0})
  const serverCursor = startActionCourse(course, {baseRates, boundaries})
  let corrections = 0
  let maxRate = 0
  for (let now = 5; now <= 20_000; now += 5) {
    const state = adapter.getState("ball", now)
    maxRate = Math.max(maxRate, Math.abs(state.changeRates.x))
    const sampledAt = now - 525
    if (sampledAt < 525 || (sampledAt - 525) % 100 !== 0) continue
    const server = advanceActionCourse(serverCursor, origin, sampledAt - 525)
    adapter.receiveSnapshot({actor: "ball", serial, sampled_at_ms: sampledAt,
      values: server.values, change_rates: server.changeRates, change_rate_bases: baseRates,
      boundaries, vectors: {position: ["x", "y"]}, reconciliation: "furthest_progress", course,
    }, {clientNowMs: now, serverMinusClientMs: 0, threshold: 18,
      afterClientCorrection: () => corrections++})
  }
  assert.equal(corrections, 1, "one correction aligns the course timeline")
  assert.ok(maxRate <= 180 + 1e-6, `course exceeds its base speed: ${maxRate}`)
}

{
  const adapter = createActorAdapter()
  adapter.attachActor("ball", {values: {x: 0}, changeRateBases: {x: 90},
    vectors: {position: ["x"]}, reconciliation: "furthest_progress"})
  adapter.startCourse("ball", {id: "old", origin: {x: 0}, started_at: 0, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {add: 1, milliseconds: 1000}}]}],
  }, {nowMs: 0, startedAtMs: 0, serverMinusClientMs: 0})
  const course = {id: "selected", origin: {x: 10}, started_at: 100, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 100, milliseconds: 1000}}]}]}
  const snapshot = {actor: "ball", serial: adapter.getSerial("ball"), course,
    vectors: {position: ["x"]}, change_rate_bases: {x: 90}, reconciliation: "furthest_progress",
    furthest_progress_winner: "server"}
  adapter.receiveSnapshot({...snapshot, sampled_at_ms: 200, values: {x: 19}, change_rates: {x: 90}}, {
    clientNowMs: 700, serverMinusClientMs: 0, threshold: 1,
  })
  assert.equal(adapter.getState("ball", 700).values.x, 64)
  adapter.receiveSnapshot({...snapshot, sampled_at_ms: 800, values: {x: 73}, change_rates: {x: 90}}, {
    clientNowMs: 900, serverMinusClientMs: 0, threshold: 1,
  })
  assert.equal(adapter.getState("ball", 900).values.x, 82,
    "a selected course keeps the same clock on later snapshots")
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}})
  const course = {id: "turn", origin: {x: 0}, started_at: 500, repeat: true, steps: [
    {completion: "all", actions: [{attribute: "x", factors: {target: 10, milliseconds: 1000}}]},
    {completion: "all", actions: [{attribute: "x", factors: {target: 0, milliseconds: 1000}}]},
  ]}
  runtime.startCourse(course, {nowMs: 0, startedAtMs: 0, serverMinusClientMs: 0})
  const result = runtime.receive({sampled_at_ms: 1000, values: {x: 5}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1, course,
    beforeClientCorrection: () => false,
  })
  assert.equal(result.vectorActions.position.action, "deferred")
  assert.equal(runtime.sample(1100).values.x, 9,
    "a deferred correction leaves the local course cursor untouched")
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}})
  const course = {id: "ahead", origin: {x: 0}, started_at: 0, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 10, milliseconds: 1000}}]}]}
  runtime.startCourse(course, {nowMs: 500, startedAtMs: 500, serverMinusClientMs: 0})
  const result = runtime.receive({sampled_at_ms: 1000, values: {x: 10}, change_rates: {x: 0}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1, course,
    beforeClientCorrection: () => false,
  })
  assert.equal(result.vectorActions.position.action, "deferred")
  assert.equal(runtime.sample(1000).values.x, 5, "a deferred correction cannot advance the cursor")
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}})
  const course = {id: "turn", origin: {x: 0}, started_at: 500, repeat: true, steps: [
    {completion: "all", actions: [{attribute: "x", factors: {target: 10, milliseconds: 1000}}]},
    {completion: "all", actions: [{attribute: "x", factors: {target: 0, milliseconds: 1000}}]},
  ]}
  runtime.startCourse(course, {nowMs: 0, startedAtMs: 0, serverMinusClientMs: 0})
  runtime.receive({sampled_at_ms: 1000, values: {x: 5}, change_rates: {x: 10}}, {
    clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1, course,
  })
  assert.equal(runtime.reportSample(1250).values.x, 7.5,
    "snap recovery follows the original course cursor")
}

for (const now of [500, 750, 1000]) {
  const runtime = make()
  runtime.sample(now)
  const result = receive(runtime, 5, 500, now)
  assert.equal(result.vectorActions.position.divergence, 0)
  assert.equal(result.vectorActions.position.action, "preserve")
  assert.equal(runtime.reportSample(now).values.x, now / 100)
}
{
  const runtime = make("smooth")
  runtime.sample(1000)
  const result = receive(runtime, 1)
  assert.equal(result.vectorActions.position.divergence, 4)
  assert.equal(result.vectorActions.position.action, "correction")
  assert.equal(runtime.reportSample(1000).values.x, 6)
  assert.equal(runtime.sample(1000).values.x, 10)
  const next = receive(runtime, 6, 1000, 1000)
  assert.equal(next.vectorActions.position.divergence, 0, "presentation does not affect comparison")
}
{
  const runtime = make()
  runtime.sample(1000)
  const missing = receive(runtime, 30, 1500)
  assert.equal(missing.vectorActions.position.action, "uncompared")
  assert.equal(runtime.reportSample(1000).values.x, 10)
  const valid = receive(runtime, 5, 500)
  assert.equal(valid.vectorActions.position.action, "preserve")
  assert.equal(runtime.latestServerSample().sampled_at_ms, 1500,
    "the newest received sample remains distinct from the newest compared sample")
  assert.equal(receive(runtime, 99, 500).accepted, false, "duplicate")
  assert.equal(receive(runtime, 99, 400).accepted, false, "out of order after comparison")
}

{
  for (const [threshold, action] of [[5, "preserve"], [3, "snap"]]) {
    const runtime = make()
    runtime.sample(1000)
    const result = receive(runtime, 1, 500, 1000, threshold)
    assert.equal(result.vectorActions.position.divergence, 4)
    assert.equal(result.vectorActions.position.action, action)
  }
}
{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}})
  runtime.applyDisplacement({x: 5}, 0)
  const course = {id: "instant", started_at: 0, origin: {x: 5}, repeat: false, steps: [
    {completion: "all", actions: [{attribute: "x", factors: {add: 10, milliseconds: 1000}}]},
  ]}
  runtime.startCourse(course, {nowMs: 0, startedAtMs: 0, serverMinusClientMs: 0})
  runtime.sample(750)
  const result = runtime.receive({sampled_at_ms: 500, values: {x: 8}, change_rates: {x: 10}}, {
    clientNowMs: 750, serverMinusClientMs: 0, threshold: 1, recoverFromSnap: false,
  })
  assert.equal(result.vectorActions.position.divergence, 2)
  assert.equal(result.state.values.x, 10.5)
  assert.equal(runtime.sample(1000).values.x, 13, "the instantaneous step is not replayed")
}

{
  const runtime = make()
  runtime.sample(1000)
  const result = runtime.receive({sampled_at_ms: 500, values: {x: 1}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 0, policy: "client_authoritative",
  })
  assert.equal(result.ignoredClientAuthoritativeSnapshot, true)
  assert.equal(result.comparison, undefined, "client authority does not compare server state")
  assert.equal(runtime.reportSample(1000).values.x, 10)
}

// Historical disagreement and the need to correct now are independent.
for (const policy of ["client_responsive", "furthest_progress"]) {
  for (const correction of [undefined, "smooth"]) {
    for (const [x, rate, historical, present, action] of [
      [1, 18, 4, 0, "preserve"],
      [1, 10, 4, 4, correction ? "correction" : "snap"],
      [5, 20, 0, 5, "preserve"],
      [3, 22, 2, 4, "preserve"],
    ]) {
      const runtime = make(correction)
      runtime.sample(1000)
      const result = runtime.receive({sampled_at_ms: 500, values: {x}, change_rates: {x: rate}}, {
        clientNowMs: 1000, serverMinusClientMs: 0, threshold: 3,
        policy, recoverFromSnap: false,
      })
      assert.equal(result.comparison.vectors.position.divergence, historical)
      assert.equal(result.comparison.present.vectors.position.divergence, present)
      assert.deepEqual(result.historicalValues, {x: 5}, "the marker uses the logical state at the sample time")
      assert.equal(result.vectorActions.position.action, action)
      assert.equal(runtime.reportSample(1000).values.x, action === "preserve" ? 10 : x + rate / 2)
    }
  }
}

{
  const runtime = make("smooth")
  runtime.sample(1000)
  runtime.receive({sampled_at_ms: 500, values: {x: 1}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 3, policy: "client_responsive",
  })
  assert.equal(runtime.sample(1000).values.x, 10, "presentation still has a correction offset")
  const next = runtime.receive({sampled_at_ms: 1000, values: {x: 6}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 3, policy: "client_responsive",
  })
  assert.equal(next.comparison.present.vectors.position.divergence, 0)
  assert.equal(next.vectorActions.position.action, "preserve")
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}})
  const course = {id: "finished", origin: {x: 0}, started_at: 0, repeat: false, steps: [
    {completion: "all", actions: [{attribute: "x", factors: {target: 4, milliseconds: 500}}]},
  ]}
  const result = runtime.receive({sampled_at_ms: 500, values: {x: 4}, change_rates: {x: 8}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 5, policy: "client_responsive", course,
  })
  assert.equal(result.comparison.present.vectors.position.divergence, 4,
    "the course ends before receipt instead of continuing at its sampled rate")
  assert.equal(result.vectorActions.position.action, "preserve")
}

{
  const runtime = createActorRuntime({
    values: {x: 0}, vectors: {position: ["x"]}, extrapolation: {max_ms: 100},
  })
  const result = runtime.receive({sampled_at_ms: 0, values: {x: 0}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 2, policy: "client_responsive",
  })
  assert.equal(result.comparison.present.vectors.position.divergence, 1,
    "the comparison respects the configured prediction horizon")
  assert.equal(result.vectorActions.position.action, "preserve")
}

{
  const runtime = createActorRuntime({
    values: {x: 0}, changeRates: {x: 10}, boundaries: {x: [0, 10]}, vectors: {position: ["x"]},
  })
  const result = runtime.receive({sampled_at_ms: 500, values: {x: 8}, change_rates: {x: 10}}, {
    clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1, policy: "server_authoritative",
  })
  assert.equal(result.comparison.vectors.position.divergence, 3)
  assert.equal(result.comparison.present.vectors.position.divergence, 0)
  assert.equal(result.vectorActions.position.action, "preserve", "authority uses the bounded present state")
}
