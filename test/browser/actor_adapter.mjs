import assert from "node:assert/strict"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

const updates = []
const adapter = createActorAdapter({onState: (actor, state, meta) => updates.push({actor, state, meta})})
adapter.attachActor("pilot", {
  values: {x: 10, y: 0},
  changeRates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 1000,
  reconciliation: "client_responsive",
})

const first = adapter.receiveSnapshot({
  actor: "pilot",
  sampled_at_ms: 1000,
  values: {x: 10, y: 0},
  change_rates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1})
assert.equal(first.accepted, true)
assert.deepEqual(adapter.getState("pilot", 1000).values, {x: 10, y: 0})

const second = adapter.receiveSnapshot({
  actor: "pilot",
  sampled_at_ms: 1200,
  values: {x: 12, y: 0},
  change_rates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1})
assert.equal(second.vectorActions.position.action, "snap")
assert.deepEqual(adapter.getState("pilot", 1200).values, {x: 12, y: 0})
assert.equal(updates.length, 2, "each accepted snapshot publishes named state to the adapter")

const autoAttached = adapter.receiveSnapshot({
  actor: "drone",
  sampled_at_ms: 1200,
  values: {altitude: 50},
  change_rates: {altitude: 0},
  boundaries: {altitude: [0, 100]},
  vectors: {position: ["altitude"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1})
assert.equal(autoAttached.initial, true, "unseen actors initialize from the server sample")
assert.deepEqual(adapter.getState("drone", 1200).values, {altitude: 50})

const defaultWindowAdapter = createActorAdapter()
defaultWindowAdapter.attachActor("ship", {
  values: {x: 80, y: 0},
  changeRates: {x: 0, y: 0},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 1000,
  reconciliation: "client_responsive",
})
const defaultWindow = defaultWindowAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1000,
  values: {x: 0, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(defaultWindow.vectorActions.position.action, "preserve",
  "default 500 ms window uses the vector's max base rate (180 px/s -> 90 px), not a fixed distance")

const windowOverride = defaultWindowAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1100,
  values: {x: 0, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: {mode: "client_responsive", snap_window_ms: 100},
}, {clientNowMs: 1100, serverMinusClientMs: 0})
assert.equal(windowOverride.vectorActions.position.action, "snap",
  "a configured snap window changes the time-derived threshold")

const explicitOverride = defaultWindowAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1200,
  values: {x: 78, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1200, serverMinusClientMs: 0, threshold: 2})
assert.equal(explicitOverride.vectorActions.position.action, "snap",
  "an explicit snap distance overrides the time-derived threshold")

const perVectorAdapter = createActorAdapter()
perVectorAdapter.attachActor("rig", {
  values: {x: 80, opacity: 30},
  changeRates: {x: 0, opacity: 0},
  boundaries: {},
  vectors: {motion: ["x"], light: ["opacity"]},
  sampledAtMs: 1000,
  reconciliation: "client_responsive",
})
const perVector = perVectorAdapter.receiveSnapshot({
  actor: "rig",
  sampled_at_ms: 1000,
  values: {x: 0, opacity: 0},
  change_rates: {x: 0, opacity: 0},
  change_rate_bases: {x: 180, opacity: 20},
  boundaries: {},
  vectors: {motion: ["x"], light: ["opacity"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(perVector.vectorActions.motion.action, "preserve",
  "the fast vector uses its own 90 unit threshold")
assert.equal(perVector.vectorActions.light.action, "snap",
  "the slower vector uses its own 10 unit threshold")
