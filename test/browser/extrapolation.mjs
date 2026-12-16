import assert from "node:assert/strict"
import {createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"
import {createActorAdapter, fixtureSerial} from "./support/actor_protocol.js"

const extrapolation = {max_ms: 100}
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8,
  `expected ${expected}, got ${actual}`)
const receive = (runtime, sampledAt, x, rate, options = {}) => runtime.receive({
  sampled_at_ms: sampledAt, values: {x}, change_rates: {x: rate},
}, {clientNowMs: sampledAt, reconcile: false, ...options})

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation})
  receive(runtime, 100, 10, 20)
  close(runtime.sample(150).values.x, 11)
  close(runtime.sample(200).values.x, 12)
  assert.equal(runtime.sample(200).changeRates.x, 0)
  close(runtime.sample(500).values.x, 12)
  receive(runtime, 500, 12, -10)
  close(runtime.sample(550).values.x, 11.5)
}

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation})
  receive(runtime, 100, 10, 100, {clientNowMs: 180, serverMinusClientMs: 0})
  close(runtime.sample(180).values.x, 18)
  close(runtime.sample(250).values.x, 20)
  assert.equal(runtime.sample(250).changeRates.x, 0)
  const late = createActorRuntime({values: {x: 0}, extrapolation})
  receive(late, 100, 10, 100, {clientNowMs: 500, serverMinusClientMs: 0})
  close(late.sample(500).values.x, 20)
  close(late.sample(900).values.x, 20)
}

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation, correction: {mode: "smooth", time_constant_ms: 100}})
  const update = receive(runtime, 100, 10, 100)
  close(update.state.values.x, 0)
  close(runtime.sample(150).values.x, 15 - 10 * Math.exp(-0.5))
  close(runtime.reportSample(150).values.x, 15)
  close(runtime.sample(300).values.x, 20 - 10 * Math.exp(-2))
}

{
  const adapter = createActorAdapter()
  const snapshot = {actor: "remote", sampled_at_ms: 100, values: {x: 10}, change_rates: {x: 100},
    reconciliation: "server_authoritative", extrapolation, correction: "smooth"}
  adapter.receiveSnapshot(snapshot, {clientNowMs: 180, serverMinusClientMs: 0})
  close(adapter.getState("remote", 180).values.x, 18)
  close(adapter.getState("remote", 250).values.x, 20)
}

{
  const runtime = createActorRuntime({values: {x: 0}, boundaries: {x: [0, 11]}, extrapolation})
  receive(runtime, 100, 10, 100)
  close(runtime.sample(150).values.x, 11)
  assert.equal(runtime.sample(150).changeRates.x, 0)
  close(runtime.sample(500).values.x, 11)
}

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation})
  const course = {id: "move", started_at: 100, origin: {x: 0}, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 10, milliseconds: 100}, options: {}}]}]}
  receive(runtime, 100, 0, 100, {course})
  close(runtime.sample(150).values.x, 5)
  close(runtime.sample(300).values.x, 10)
  receive(runtime, 300, 10, 20, {course: null})
  close(runtime.sample(350).values.x, 11)
  close(runtime.sample(500).values.x, 12)
}

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation})
  receive(runtime, 100, 10, 100)
  receive(runtime, 100, 10, 100, {clientNowMs: 170})
  close(runtime.sample(300).values.x, 20)
  assert.equal(runtime.sample(300).changeRates.x, 0, "duplicate samples cannot extend prediction")
  runtime.setChangeRates({x: 10}, 300)
  close(runtime.sample(1300).values.x, 30, "local rates remain independent of the prediction limit")
}

{
  for (const config of [{max_ms: 0}, {max_ms: -1}, {max_ms: Infinity}, {}, {max_ms: 100, unknown: 1}]) {
    assert.throws(() => createActorRuntime({values: {x: 0}, extrapolation: config}))
  }
}

{
  const runtime = createActorRuntime({values: {x: 0}, extrapolation, correction: "smooth"})
  receive(runtime, 100, 10, 100)
  const before = runtime.sample(150).values.x
  const turn = receive(runtime, 150, 15, -100)
  close(turn.state.values.x, before)
  close(runtime.sample(200).values.x, 10 - 10 * Math.exp(-1))
  const stop = receive(runtime, 200, 10, 0)
  close(stop.state.values.x, 10 - 10 * Math.exp(-1))
  close(runtime.reportSample(400).values.x, 10)
}

{
  const {createActorRenderer} = await import("../../priv/static/assets/js/lush_actor_renderer.js")
  const adapter = createActorAdapter()
  const attributes = new Map([
    ["data-lush-actor", "remote"], ["data-lush-serial", fixtureSerial],
    ["data-lush-bindings", JSON.stringify({x: "data-x"})], ["data-x", "10"],
  ])
  const element = {isConnected: true, getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, String(value))}
  const root = {querySelectorAll: selector => selector.includes("data-lush-actor") ? [element] : []}
  let frame = null
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frame = null }
  const renderer = createActorRenderer({root, getActorState: adapter.getState, getActorSerial: adapter.getSerial})
  adapter.receiveSnapshot({actor: "remote", sampled_at_ms: 100, values: {x: 10}, change_rates: {x: 100},
    reconciliation: "server_authoritative", extrapolation}, {clientNowMs: 100})
  renderer.render("remote", 100)
  assert.equal(typeof frame, "function")
  const first = frame
  frame = null
  first(150)
  close(Number(attributes.get("data-x")), 15)
  const final = frame
  frame = null
  final(250)
  close(Number(attributes.get("data-x")), 20)
  assert.equal(frame, null, "rendering stops at the prediction horizon")
  renderer.destroy()
  delete globalThis.requestAnimationFrame
  delete globalThis.cancelAnimationFrame
}
