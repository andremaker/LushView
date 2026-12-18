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

const boundedCourse = {id: "bounded", repeat: false, steps: [{completion: "all", actions: [
  {attribute: "y", factors: {rate: 20, milliseconds: 1000}, options: {}},
]}]}
assert.equal(runtime.createActor("bounded", {attributes: {y: {
  value: 0, boundaries: [0, 10], on_boundary: "stop_action",
}}, initial_course: boundedCourse}, {nowMs: 1000}).accepted, true)
assert.equal(runtime.getState("bounded", 1600).values.y, 10)
assert.equal(runtime.getState("bounded", 1600).courseActive, false)
assert.equal(runtime.startCourse("bounded", boundedCourse, {nowMs: 2000}).accepted, true)
assert.equal(runtime.getState("bounded", 2100).courseActive, false)

const serverRuntime = createActorAdapter()
serverRuntime.reset("aaaaaaaaaaaaaaaaaaaaaaaa")
const received = serverRuntime.receiveSnapshot({actor: "server-bounded", serial: "0:aaaaaaaaaaaaaaaaaaaaaaaa:1",
  created: true, sampled_at_ms: 1000,
  values: {y: 0}, change_rates: {y: 0}, boundaries: {y: [0, 10]}, boundary_policies: {y: "stop_action"},
  reconciliation: "client_responsive"}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(received.accepted, true)
serverRuntime.startCourse("server-bounded", boundedCourse, {nowMs: 1000})
assert.equal(serverRuntime.getState("server-bounded", 1600).courseActive, false)
assert.equal(serverRuntime.getState("server-bounded", 1600).values.y, 10)
