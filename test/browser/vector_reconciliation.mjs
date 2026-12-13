import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"

const fixtures = JSON.parse(readFileSync(new URL("../fixtures/vector_reconciliation_parity.json", import.meta.url)))

for (const fixture of fixtures.cases) {
  const runtime = createActorRuntime({
    values: fixture.client_values,
    changeRates: fixture.client_change_rates,
    boundaries: fixture.boundaries,
    vectors: fixture.vectors,
    sampledAtMs: fixture.client_now_ms,
  })
  const result = runtime.receive({
    sampled_at_ms: fixture.sampled_at_ms,
    values: fixture.server_values,
    change_rates: fixture.server_change_rates,
  }, {
    clientNowMs: fixture.client_now_ms,
    serverMinusClientMs: fixture.server_minus_client_ms,
    threshold: fixture.threshold,
  })

  assert.equal(result.accepted, true, `${fixture.name}: sample accepted`)
  assert.deepEqual(result.projectedServerValues, fixture.expected_projected_server_values,
    `${fixture.name}: projected server values`)
  assert.deepEqual(result.state.values, fixture.expected_client_values,
    `${fixture.name}: reconciled client values`)

  for (const [vector, expected] of Object.entries(fixture.expected_vector_actions)) {
    assert.equal(result.vectorActions[vector].action, expected.action,
      `${fixture.name}: ${vector} action`)
    assert.ok(Math.abs(result.vectorActions[vector].divergence - expected.divergence) < 1e-9,
      `${fixture.name}: ${vector} resultant divergence`)
  }

  if (fixture.name.includes("overlapping")) {
    const reversedVectors = Object.fromEntries(Object.entries(fixture.vectors).reverse())
    const reversed = createActorRuntime({
      values: fixture.client_values,
      changeRates: fixture.client_change_rates,
      boundaries: fixture.boundaries,
      vectors: reversedVectors,
      sampledAtMs: fixture.client_now_ms,
    }).receive({
      sampled_at_ms: fixture.sampled_at_ms,
      values: fixture.server_values,
      change_rates: fixture.server_change_rates,
    }, {
      clientNowMs: fixture.client_now_ms,
      serverMinusClientMs: fixture.server_minus_client_ms,
      threshold: fixture.threshold,
    })

    assert.deepEqual(reversed.state.values, result.state.values,
      `${fixture.name}: vector order does not affect snapped attributes`)
    assert.deepEqual(reversed.vectorActions, result.vectorActions,
      `${fixture.name}: vector order does not affect decisions`)
  }
}

const advancing = createActorRuntime({values: {x: 0}, changeRates: {x: 2}, sampledAtMs: 1000})
assert.deepEqual(advancing.sample(1500), {
  values: {x: 1},
  changeRates: {x: 2},
  sampledAtMs: 1500,
  courseActive: false,
  courseId: null,
},
  "runtime samples its owned named values without a renderer")

const currentSample = advancing.receive({sampled_at_ms: 1000, values: {x: 1}, change_rates: {x: 2}}, {
  clientNowMs: 1500, serverMinusClientMs: 0, threshold: 0,
})
assert.equal(currentSample.accepted, true, "current server samples are registered")
assert.equal(advancing.latestServerSample().sampled_at_ms, 1000, "runtime retains the latest accepted server sample")

const stale = advancing.receive({sampled_at_ms: 900, values: {x: 100}, change_rates: {x: 0}}, {
  clientNowMs: 1500, serverMinusClientMs: 0, threshold: 0,
})
assert.equal(stale.accepted, false, "older server samples are ignored")
assert.deepEqual(stale.state.values, {x: 1}, "ignoring a stale sample preserves client logical state")
