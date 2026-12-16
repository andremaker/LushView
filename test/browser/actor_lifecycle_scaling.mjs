import assert from "node:assert/strict"
import test from "node:test"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

test("removing independent actors does not visit the actor collection", () => {
  const runtime = createActorAdapter()
  for (let index = 0; index < 500; index++) {
    runtime.createActor(`actor/${index}`, {attributes: {x: {value: index}}}, {nowMs: 1000})
  }
  const values = Map.prototype.values
  let visits = 0
  try {
    Map.prototype.values = function* () {
      for (const value of values.call(this)) { visits++; yield value }
    }
    for (let index = 0; index < 250; index++) assert.equal(runtime.removeActor(`actor/${index}`), true)
  } finally { Map.prototype.values = values }
  assert.equal(visits, 0)
})

test("control dependency index follows replacements and preserves shared controls", () => {
  const runtime = createActorAdapter()
  const session = "aaaaaaaaaaaaaaaaaaaaaaaa"
  const serial = n => `0:${session}:${n}`
  runtime.reset(session)
  for (const [i, actor] of ["a", "b", "c"].entries()) {
    runtime.receiveSnapshot({actor, serial: serial(i + 1), created: true,
      sampled_at_ms: 1000, values: {x: 0}, change_rates: {x: 0}}, {clientNowMs: 1000})
  }
  const shared = {type: "keyboard", revision: 0, inputs: [
    {actor: "a", serial: serial(1), kind: "attribute", name: "x"},
    {actor: "b", serial: serial(2), kind: "attribute", name: "x"},
  ], courses: [{actor: "a", serial: serial(1)}, {actor: "b", serial: serial(2)}]}
  for (const [actor, n] of [["b", 2], ["c", 3]]) {
    assert.equal(runtime.updateActorControls({actor, serial: serial(n), controls: {shared}}), true)
  }
  assert.deepEqual(runtime.getControlDependents("a").map(x => x.actor).sort(), ["b", "c"])
  assert.equal(runtime.updateActorControls({actor: "c", serial: serial(3), controls: {}}), true)
  assert.equal(runtime.removeActor("a", serial(1)), true)
  assert.deepEqual(runtime.getControls("b").shared.inputs.map(input => input.actor), ["b"])
  assert.deepEqual(runtime.getControls("b").shared.courses.map(course => course.actor), ["b"])
  assert.equal(runtime.getControls("b").shared.revision, 1)
  assert.deepEqual(runtime.getControls("c"), {})
  assert.equal(runtime.applyControlInput("b", "shared", {kind: "attribute", name: "x", change_rate: 3}, 1000).accepted, true)
  assert.equal(runtime.removeActor("b", serial(2)), true)
  assert.deepEqual(runtime.getControlDependents("a"), [])
  assert.deepEqual(runtime.getControlDependents("b"), [])
})
