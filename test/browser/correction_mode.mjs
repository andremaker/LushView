import assert from "node:assert/strict"
import {createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"
import {createActorAdapter, fixtureSerial} from "./support/actor_protocol.js"

const correction = {mode: "smooth", time_constant_ms: 100}
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8,
  `expected ${expected}, got ${actual}`)

for (const [start, target, boundary] of [[5, -5, 0], [5, 15, 10]]) {
  const runtime = createActorRuntime({values: {x: 0, y: start + (boundary === 0 ? 2 : -2)},
    boundaries: {y: [0, 10]}, correction: {mode: "smooth", time_constant_ms: 1000}})
  const course = {id: "boundary", started_at: 100, origin: {x: 10, y: start}, repeat: false,
    boundary_policies: {y: "stop_action"}, steps: [{completion: "all", actions: [
      {attribute: "x", factors: {target: 20, milliseconds: 1000}, options: {}},
      {attribute: "y", factors: {target, milliseconds: 1000}, options: {}},
    ]}]}
  runtime.receive({sampled_at_ms: 100, values: {x: 10, y: start}}, {
    clientNowMs: 100, reconcile: false, course,
  })
  const before = runtime.sample(599)
  assert.notEqual(before.values.y, boundary, "correction remains active before the hit")
  const hit = runtime.sample(600)
  close(hit.values.y, boundary)
  close(hit.changeRates.y, 0)
  assert.ok(hit.values.x < 15, "other attributes retain smooth correction")
  close(runtime.sample(800).values.y, boundary)
}

{
  const runtime = createActorRuntime({values: {y: 4}, boundaries: {y: [0, 10]}, correction})
  const update = runtime.receive({sampled_at_ms: 100, values: {y: 0}, change_rates: {y: 0}}, {
    clientNowMs: 100, reconcile: false,
  })
  close(update.state.values.y, 0)
  close(runtime.sample(150).values.y, 0)
}

{
  const runtime = createActorRuntime({values: {x: 0}, sampledAtMs: 0, correction})
  const result = runtime.receive({sampled_at_ms: 100, values: {x: 10}, change_rates: {x: 0}}, {
    clientNowMs: 100, reconcile: false,
  })
  close(result.state.values.x, 0)
  close(runtime.sample(200).values.x, 10 * (1 - Math.exp(-1)))
  close(runtime.sample(300).values.x, 10 * (1 - Math.exp(-2)))
}

{
  const runtime = createActorRuntime({values: {x: 0}, sampledAtMs: 0, correction})
  runtime.receive({sampled_at_ms: 100, values: {x: 10}}, {clientNowMs: 100, reconcile: false})
  const before = runtime.sample(150).values.x
  const update = runtime.receive({sampled_at_ms: 150, values: {x: 20}}, {
    clientNowMs: 150, reconcile: false,
  })
  close(update.state.values.x, before)
  close(runtime.sample(250).values.x, before + (20 - before) * (1 - Math.exp(-1)))
}

{
  const runtime = createActorRuntime({values: {x: 0}, sampledAtMs: 0, correction})
  const course = {
    id: "move", started_at: 100, origin: {x: 10}, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 20, milliseconds: 100}, options: {}}]}],
  }
  const update = runtime.receive({sampled_at_ms: 100, values: {x: 10}, change_rates: {x: 100}}, {
    clientNowMs: 100, reconcile: false, course,
  })
  close(update.state.values.x, 0)
  close(runtime.sample(150).values.x, 5 + 10 * (1 - Math.exp(-0.5)))
  close(runtime.sample(200).values.x, 10 + 10 * (1 - Math.exp(-1)))
}

{
  const adapter = createActorAdapter()
  const snapshot = {
    actor: "remote", sampled_at_ms: 0, values: {x: 0}, change_rates: {x: 0},
    reconciliation: "server_authoritative", correction,
  }
  adapter.receiveSnapshot(snapshot, {clientNowMs: 0, serverMinusClientMs: 0})
  const update = adapter.receiveSnapshot({...snapshot, sampled_at_ms: 100, values: {x: 10}}, {
    clientNowMs: 100, serverMinusClientMs: 0,
  })
  close(update.state.values.x, 0)
  close(adapter.getState("remote", 200).values.x, 10 * (1 - Math.exp(-1)))
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}, sampledAtMs: 0, correction})
  const events = []
  const result = runtime.receive({sampled_at_ms: 100, values: {x: 10}}, {
    clientNowMs: 100, serverMinusClientMs: 0, threshold: 1,
    beforeClientCorrection: event => events.push(event),
    afterClientCorrection: event => events.push(event),
  })
  close(result.state.values.x, 0)
  assert.equal(result.vectorActions.position.action, "correction")
  assert.equal(events.length, 2)
  assert.equal(events[0].effect, "correction")
  assert.equal(events[1].effect, "correction")
}

{
  const runtime = createActorRuntime({values: {x: 0}, sampledAtMs: 0})
  const result = runtime.receive({sampled_at_ms: 100, values: {x: 10}}, {clientNowMs: 100, reconcile: false})
  assert.equal(result.state.values.x, 10, "the default retains immediate correction")
  assert.throws(() => createActorRuntime({values: {x: 0}, correction: {mode: "smooth", time_constant_ms: 0}}))
}

{
  const adapter = createActorAdapter()
  const course = {id: "same", started_at: 0, origin: {x: 0}, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 0, milliseconds: 1000}, options: {}}]}]}
  const snapshot = {actor: "remote", sampled_at_ms: 0, values: {x: 0}, correction, course}
  adapter.receiveSnapshot(snapshot, {clientNowMs: 0, serverMinusClientMs: 0})
  const update = adapter.receiveSnapshot({...snapshot, sampled_at_ms: 100, values: {x: 10}}, {clientNowMs: 100, serverMinusClientMs: 0})
  assert.equal(update.accepted, true, "correction mode consumes newer samples of the same course")
  close(update.state.values.x, 0)
  close(adapter.reportSample("remote", 150).values.x, 10)
  close(adapter.getState("remote", 200).values.x, 10 * (1 - Math.exp(-1)))
}

{
  const runtime = createActorRuntime({values: {x: 0}, vectors: {position: ["x"]}, correction})
  let after = false
  const update = runtime.receive({sampled_at_ms: 100, values: {x: 10}}, {
    clientNowMs: 100, serverMinusClientMs: 0, threshold: 1,
    beforeClientCorrection: () => false,
    afterClientCorrection: () => { after = true },
  })
  assert.equal(update.vectorActions.position.action, "deferred")
  close(runtime.sample(200).values.x, 0)
  assert.equal(after, false)
}

{
  const {createActorRenderer} = await import("../../priv/static/assets/js/lush_actor_renderer.js")
  const adapter = createActorAdapter()
  const attributes = new Map([
    ["data-lush-actor", "remote"], ["data-lush-serial", fixtureSerial],
    ["data-lush-bindings", JSON.stringify({x: "data-x"})], ["data-x", "0"],
  ])
  const element = {
    isConnected: true,
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, String(value)),
  }
  const root = {querySelectorAll: selector => selector.includes("data-lush-actor") ? [element] : []}
  let frame = null
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frame = null }
  const renderer = createActorRenderer({root, getActorState: adapter.getState, getActorSerial: adapter.getSerial})
  const snapshot = {actor: "remote", sampled_at_ms: 0, values: {x: 0}, correction}
  adapter.receiveSnapshot(snapshot, {clientNowMs: 0, serverMinusClientMs: 0})
  adapter.receiveSnapshot({...snapshot, sampled_at_ms: 100, values: {x: 10}}, {clientNowMs: 100, serverMinusClientMs: 0})
  renderer.render("remote", 100)
  assert.equal(typeof frame, "function", "stationary corrected actors keep rendering")
  frame(200)
  close(Number(attributes.get("data-x")), 10 * (1 - Math.exp(-1)))
  renderer.destroy()
  delete globalThis.requestAnimationFrame
  delete globalThis.cancelAnimationFrame
}

{
  const runtime = createActorRuntime({values: {x: 0}, correction})
  runtime.receive({sampled_at_ms: 100, values: {x: 10}, change_rates: {x: 100}}, {
    clientNowMs: 200, serverMinusClientMs: 0, reconcile: false,
  })
  close(runtime.sample(200).values.x, 0)
  close(runtime.reportSample(300).values.x, 30)
  close(runtime.sample(300).values.x, 30 - 20 * Math.exp(-1))
}

{
  const runtime = createActorRuntime({values: {x: 0}, correction})
  const course = {id: "move", started_at: 0, origin: {x: 0}, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 100, milliseconds: 1000}, options: {}}]}]}
  runtime.receive({sampled_at_ms: 0, values: {x: 0}, change_rates: {x: 100}}, {
    clientNowMs: 0, reconcile: false, course,
  })
  close(runtime.sample(50).values.x, 5)
  close(runtime.setServerClockOffset(100, 50).values.x, 5)
  close(runtime.reportSample(50).values.x, 15)
  close(runtime.sample(150).values.x, 25 - 10 * Math.exp(-1))
  runtime.receive({sampled_at_ms: 250, values: {x: 30}, change_rates: {x: 20}}, {
    clientNowMs: 150, serverMinusClientMs: 100, reconcile: false, course: null,
  })
  close(runtime.reportSample(250).values.x, 32)
}

{
  const runtime = createActorRuntime({values: {x: 0}, correction})
  const course = {id: "back-and-forth", started_at: 0, origin: {x: 0}, repeat: false, steps: [
    {completion: "all", actions: [{attribute: "x", factors: {target: 10, milliseconds: 100}, options: {}}]},
    {completion: "all", actions: [{attribute: "x", factors: {target: 0, milliseconds: 100}, options: {}}]},
  ]}
  runtime.receive({sampled_at_ms: 0, values: {x: 0}, change_rates: {x: 100}}, {
    clientNowMs: 0, serverMinusClientMs: 0, reconcile: false, course,
  })
  runtime.receive({sampled_at_ms: 50, values: {x: 5}, change_rates: {x: 100}}, {
    clientNowMs: 150, serverMinusClientMs: 0, reconcile: false, course,
  })
  close(runtime.reportSample(150).values.x, 5)
}

{
  const runtime = createActorRuntime({values: {x: 78}, changeRates: {x: 10}, vectors: {motion: ["x"]},
    sampledAtMs: 1000, correction})
  const result = runtime.receive({sampled_at_ms: 1000, values: {x: 0}, change_rates: {x: 10}}, {
    clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1,
  })
  assert.equal(result.vectorActions.motion.action, "correction")
  close(runtime.reportSample(1250).values.x, 80.5)
  close(runtime.reportSample(1400).values.x, 4)
}

{
  const runtime = createActorRuntime({values: {constructor: 3}})
  assert.equal(runtime.sample(0).values.constructor, 3, "attribute names do not inherit correction offsets")
  const corrected = createActorRuntime({values: {constructor: 3}, correction})
  corrected.receive({sampled_at_ms: 100, values: {constructor: 10}}, {clientNowMs: 100, reconcile: false})
  close(corrected.sample(200).values.constructor, 10 - 7 * Math.exp(-1))
}
