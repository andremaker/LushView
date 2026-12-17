import assert from "node:assert/strict"
import {createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"

const make = (correction) => createActorRuntime({
  values: {x: 0}, changeRates: {x: 10}, vectors: {position: ["x"]},
  sampledAtMs: 0, correction,
})
const receive = (runtime, x, time = 500, now = 1000, threshold = 1) =>
  runtime.receive({sampled_at_ms: time, values: {x}, change_rates: {x: 10}}, {
    clientNowMs: now, serverMinusClientMs: 0, threshold, recoverFromSnap: false,
  })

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
  assert.equal(result.comparison.different, true)
  assert.equal(result.vectorActions.position.action, "preserve")
  assert.equal(runtime.reportSample(1000).values.x, 10)
}
