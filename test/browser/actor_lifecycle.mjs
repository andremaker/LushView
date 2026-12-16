import assert from "node:assert/strict"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

const adapter = createActorAdapter()
const snapshot = (actor, generation, x) => ({
  actor, generation, sampled_at_ms: 1000, values: {x}, change_rates: {x: 0},
  change_rate_bases: {x: 10}, vectors: {}, boundaries: {}, controls: {},
  reconciliation: "client_responsive",
})
const receive = sample => adapter.receiveSnapshot(sample, {clientNowMs: 1000, serverMinusClientMs: 0})
receive(snapshot("pilot", 1, 10))
receive(snapshot("drone", 1, 20))
assert.equal(adapter.removeActor("pilot", 1), true)
assert.equal(adapter.getState("pilot", 1000), null)
assert.equal(adapter.getState("drone", 1000).values.x, 20)
assert.equal(receive(snapshot("pilot", 1, 11)).accepted, false)
assert.equal(receive(snapshot("pilot", 2, 42)).accepted, true)
assert.equal(adapter.removeActor("pilot", 1), false)
assert.equal(receive(snapshot("pilot", 1, 11)).accepted, false)
assert.equal(adapter.getState("pilot", 1000).values.x, 42)
assert.equal(adapter.getState("drone", 1000).values.x, 20)

assert.equal(adapter.createActor("spark/123", {attributes: {x: {value: 7}}}, {nowMs: 1000}).accepted, true)
assert.equal(adapter.getState("spark/123", 1000).values.x, 7)
assert.equal(adapter.createActor("spark/123", {attributes: {x: {value: 8}}}, {nowMs: 1000}).accepted, false)

import {createActorRenderer} from "../../priv/static/assets/js/lush_actor_renderer.js"
import {createLushActorHook} from "../../priv/static/assets/js/lush_actor_hook.js"

{
  const attrs = new Map([
    ["data-lush-actor", "pilot"], ["data-lush-bindings", JSON.stringify({x: "cx"})], ["cx", "0"],
  ])
  const element = {
    isConnected: true,
    getAttribute: key => attrs.get(key) ?? null,
    setAttribute: (key, value) => attrs.set(key, String(value)),
  }
  const root = {querySelectorAll: () => [element]}
  const renderer = createActorRenderer({
    root,
    getActorState: (actor, now) => adapter.getState(actor, now),
    getActorGeneration: actor => adapter.getGeneration(actor),
  })
  renderer.render("pilot", 1000)
  assert.equal(attrs.get("cx"), "0", "an old element cannot bind to a replacement actor")
  renderer.refresh(1000)
  assert.equal(attrs.get("cx"), "0", "an unrelated patch cannot revive an old binding")
  attrs.set("data-lush-generation", "2") // A native template patch supplies the new binding.
  renderer.refresh(1000)
  assert.equal(attrs.get("cx"), "42")
  renderer.destroy()
}

{
  const shared = {type: "keyboard", inputs: [
    {actor: "pilot", kind: "attribute", name: "x"},
    {actor: "drone", kind: "attribute", name: "x"},
  ]}
  const controlsAdapter = createActorAdapter()
  const receive = (actor, x) => controlsAdapter.receiveSnapshot({
    ...snapshot(actor, 1, x), controls: {shared},
  }, {clientNowMs: 1000, serverMinusClientMs: 0})
  receive("pilot", 10)
  receive("drone", 20)
  controlsAdapter.applyControlInput("drone", "shared", {kind: "attribute", name: "x", change_rate: 3}, 1000)
  assert.equal(controlsAdapter.removeActor("pilot", 1), true)
  assert.equal(controlsAdapter.getControls("drone").shared.revision, 1)
  assert.deepEqual(controlsAdapter.getControls("drone").shared.inputs, [
    {actor: "drone", kind: "attribute", name: "x"},
  ])
  assert.equal(controlsAdapter.getState("drone", 2000).values.x, 23)
  controlsAdapter.receiveSnapshot({...snapshot("drone", 1, 20), sampled_at_ms: 2100,
    controls: {shared}}, {clientNowMs: 2100, serverMinusClientMs: 0})
  assert.equal(controlsAdapter.getControls("drone").shared.revision, 1,
    "a delayed snapshot cannot restore removed shared bindings")
  assert.deepEqual(controlsAdapter.getControls("drone").shared.inputs, [
    {actor: "drone", kind: "attribute", name: "x"},
  ])
}

{
  const events = new Map()
  const previousWindow = globalThis.window
  globalThis.window = {}
  const root = {
    getAttribute: () => null, querySelectorAll: () => [], contains: () => true,
    addEventListener() {}, removeEventListener() {},
  }
  const hook = {
    el: root,
    handleEvent(name, callback) { events.set(name, callback); return name },
    removeHandleEvent(name) { events.delete(name) },
    pushEvent() {},
  }
  const lifecycle = createLushActorHook()
  lifecycle.mounted.call(hook)
  const receive = events.get("lush:actor_snapshot")
  receive(snapshot("pilot", 1, 10))
  receive(snapshot("drone", 1, 20))
  events.get("lush:actor_controls")({actor: "drone", generation: 1,
    controls: {shared: {type: "keyboard", inputs: [{actor: "drone", kind: "attribute", name: "x"}]}},
    control_inputs: {}})
  assert.equal(globalThis.window.LushView.actors.get("drone").controls.definitions.shared.inputs.length, 1)
  events.get("lush:actor_removed")({actor: "pilot", generation: 1})
  assert.equal(hook._lushActor.actorAdapter.getState("pilot", 1000), null)
  assert.equal(hook._lushActor.actorAdapter.getState("drone", 1000).values.x, 20)
  receive(snapshot("pilot", 1, 99))
  assert.equal(hook._lushActor.actorAdapter.getState("pilot", 1000), null)
  receive(snapshot("pilot", 2, 42))
  events.get("lush:actor_removed")({actor: "pilot", generation: 1})
  assert.equal(hook._lushActor.actorAdapter.getState("pilot", 1000).values.x, 42)
  assert.equal(globalThis.window.LushView.actors.get("pilot").state.values.x, 42)
  lifecycle.destroyed.call(hook)
  assert.equal(globalThis.window.LushView.actors.get("pilot"), null)
  assert.equal(events.size, 0)
  if (previousWindow === undefined) delete globalThis.window
  else globalThis.window = previousWindow
}

{
  const {readFileSync} = await import("node:fs")
  const trace = JSON.parse(readFileSync(new URL("../fixtures/actor_lifecycle_parity.json", import.meta.url)))
  const runtime = createActorAdapter()
  for (const step of trace) {
    const result = step.operation === "create"
      ? runtime.createActor(step.actor, {attributes: {x: {value: step.x}}}, {nowMs: 1000})
      : {accepted: runtime.removeActor(step.actor)}
    assert.equal(result.accepted, step.accepted)
    if (step.accepted && step.operation === "create") {
      assert.equal(result.generation, step.generation)
      assert.equal(runtime.getState(step.actor, 1000).values.x, step.x)
    }
  }
  assert.equal(runtime.getState("drone/2", 1000).values.x, 20)
  assert.equal(runtime.getState("player/1", 1000).values.x, 42)
}

{
  const runtime = createActorAdapter()
  const course = {id: "rise", repeat: false, steps: [{completion: "all", actions: [
    {attribute: "x", factors: {add: 10, milliseconds: 1000}, options: {}},
  ]}]}
  assert.equal(runtime.createActor("moving", {attributes: {x: {value: 0}}, initial_course: course},
    {nowMs: 1000}).accepted, true)
  assert.equal(runtime.getState("moving", 1500).values.x, 5)
  assert.equal(runtime.removeActor("moving"), true)
  assert.equal(runtime.getState("moving", 2000), null)
}
