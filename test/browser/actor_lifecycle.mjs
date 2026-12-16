import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

const trace = JSON.parse(readFileSync(new URL("../fixtures/actor_lifecycle_parity.json", import.meta.url)))
const runtime = createActorAdapter()
for (const step of trace) {
  const result = step.operation === "create"
    ? runtime.createActor(step.actor, {attributes: {x: {value: step.x}}}, {nowMs: 1000})
    : {accepted: runtime.removeActor(step.actor)}
  assert.equal(result.accepted, step.accepted)
  if (step.accepted && step.operation === "create") {
    const [origin, , counter] = result.serial.split(":")
    assert.equal(origin, "1")
    assert.equal(Number(counter), step.counter)
    assert.equal(runtime.getState(step.actor, 1000).values.x, step.x)
  }
}
assert.equal(runtime.getState("drone/2", 1000).values.x, 20)
assert.equal(runtime.getState("player/1", 1000).values.x, 42)

const course = {id: "rise", repeat: false, steps: [{completion: "all", actions: [
  {attribute: "x", factors: {add: 10, milliseconds: 1000}, options: {}},
]}]}
assert.equal(runtime.createActor("moving", {attributes: {x: {value: 0}}, initial_course: course},
  {nowMs: 1000}).accepted, true)
assert.equal(runtime.getState("moving", 1500).values.x, 5)
assert.equal(runtime.removeActor("moving"), true)
assert.equal(runtime.getState("moving", 2000), null)
