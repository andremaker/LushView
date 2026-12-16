import assert from "node:assert/strict"
import test, {mock} from "node:test"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"
import {createActorRenderer, preserveActorAttributes} from "../../priv/static/assets/js/lush_actor_renderer.js"
import {createLushActorHook} from "../../priv/static/assets/js/lush_actor_hook.js"

const session = "aaaaaaaaaaaaaaaaaaaaaaaa"
const nextSession = "bbbbbbbbbbbbbbbbbbbbbbbb"
const serial = (n, s = session) => `0:${s}:${n}`
const sample = (actor, serial, x, created = false, extra = {}) => ({
  actor, serial, ...(created ? {created: true} : {}), sampled_at_ms: 1000,
  values: {x}, change_rates: {x: 0}, change_rate_bases: {x: 10},
  vectors: {}, boundaries: {}, controls: {}, reconciliation: "client_responsive", ...extra,
})
const receive = (runtime, snapshot) => runtime.receiveSnapshot(snapshot, {clientNowMs: 1000, serverMinusClientMs: 0})
const config = x => ({attributes: {x: {value: x}}})

test("server and browser allocate independently, even when their counters interleave", () => {
  const runtime = createActorAdapter()
  runtime.reset(session)
  const local = ["local/a", "local/b", "local/c"].map(id => runtime.createActor(id, config(1), {nowMs: 1000}).serial)
  assert.deepEqual(local.map(s => s.split(":").filter((_, i) => i !== 1).join(":")), ["1:1", "1:2", "1:3"])
  assert.equal(receive(runtime, sample("remote/a", serial(1), 10, true)).accepted, true)
  const next = runtime.createActor("local/d", config(2), {nowMs: 1000}).serial
  assert.equal(next, local[0].replace(/:1$/, ":4"))
  assert.equal(receive(runtime, sample("remote/b", serial(2), 20, true)).accepted, true)
  assert.equal(runtime.getSerial("remote/a"), serial(1))
  assert.equal(runtime.getSerial("remote/b"), serial(2))
})

test("conflicts warn once and leave existing state, controls and course untouched", () => {
  const warnings = mock.method(console, "warn", () => {})
  try {
    const runtime = createActorAdapter()
    runtime.reset(session)
    const local = runtime.createActor("same", config(7), {nowMs: 1000}).serial
    const controls = {move: {type: "keyboard", inputs: [{actor: "same", serial: local, kind: "attribute", name: "x"}]}}
    assert.equal(runtime.updateActorControls({actor: "same", serial: local, controls}), true)
    const course = {id: "move", repeat: false, started_at: 1000, origin: {x: 7}, steps: [
      {completion: "all", actions: [{attribute: "x", factors: {add: 10, milliseconds: 1000}, options: {}}]},
    ]}
    assert.equal(runtime.startCourse("same", course, {nowMs: 1000}).accepted, true)
    const before = runtime.getState("same", 1000)
    const beforeControls = runtime.getControls("same")
    assert.equal(receive(runtime, sample("same", serial(1), 99, true)).reason, "actor_exists")
    assert.equal(runtime.createActor("same", config(123), {nowMs: 1000}).reason, "actor_exists")
    assert.equal(warnings.mock.callCount(), 2)
    assert.match(warnings.mock.calls[0].arguments[0], /same.*already in use/)
    assert.deepEqual(runtime.getState("same", 1000), before)
    assert.deepEqual(runtime.getControls("same"), beforeControls)
    assert.equal(runtime.getSerial("same"), local)
    assert.equal(receive(runtime, sample("same", serial(1), 99)).accepted, false)
    assert.equal(runtime.removeActor("same", local), true)
    assert.equal(receive(runtime, sample("same", serial(1), 99, true)).accepted, false)
    assert.equal(receive(runtime, sample("same", serial(1), 99)).accepted, false)
    assert.equal(warnings.mock.callCount(), 2)
    assert.equal(receive(runtime, sample("same", serial(2), 42, true)).accepted, true)
  } finally { warnings.mock.restore() }
})

test("old samples, removals, controls and element bindings cannot affect a replacement", () => {
  const runtime = createActorAdapter()
  runtime.reset(session)
  receive(runtime, sample("pilot", serial(1), 10, true))
  assert.equal(runtime.removeActor("pilot", serial(1)), true)
  assert.equal(receive(runtime, sample("pilot", serial(1), 99)).accepted, false)
  assert.equal(receive(runtime, sample("pilot", serial(1), 99, true)).accepted, false)
  receive(runtime, sample("pilot", serial(2), 42, true))
  assert.equal(runtime.removeActor("pilot", serial(1)), false)
  assert.equal(runtime.updateActorControls({actor: "pilot", serial: serial(1), controls: {}}), false)
  assert.equal(receive(runtime, sample("pilot", serial(1), 99)).accepted, false)
  assert.equal(runtime.getState("pilot", 1000).values.x, 42)

  const attrs = new Map([["data-lush-actor", "pilot"], ["data-lush-serial", serial(1)],
    ["data-lush-bindings", JSON.stringify({x: "cx"})], ["cx", "0"],
    ["data-lush-compositions", JSON.stringify({position: [{actor: "pilot", attribute: "x", serial: serial(1)}]})],
    ["position", "0"]])
  const element = {isConnected: true, getAttribute: key => attrs.get(key) ?? null,
    setAttribute: (key, value) => attrs.set(key, String(value))}
  const renderer = createActorRenderer({root: {querySelectorAll: () => [element]},
    getActorState: (actor, now) => runtime.getState(actor, now), getActorSerial: actor => runtime.getSerial(actor)})
  renderer.refresh(1000)
  assert.equal(attrs.get("cx"), "0")
  assert.equal(attrs.get("position"), "0")
  attrs.set("data-lush-serial", serial(2))
  attrs.set("data-lush-compositions", JSON.stringify({position: [{actor: "pilot", attribute: "x", serial: serial(2)}]}))
  renderer.refresh(1000)
  assert.equal(attrs.get("cx"), "42")
  assert.equal(attrs.get("position"), "42")
  renderer.destroy()
  const patched = new Map(attrs)
  patched.set("data-lush-serial", serial(3))
  const replacement = {...element, getAttribute: key => patched.get(key) ?? null,
    setAttribute: (key, value) => patched.set(key, String(value))}
  assert.equal(preserveActorAttributes(element, replacement), false)
})

test("unversioned compositions cannot preserve stale rendered attributes", () => {
  const composition = JSON.stringify({position: [{actor: "pilot", attribute: "x"}]})
  const element = value => {
    const attrs = new Map([["data-lush-compositions", composition], ["position", value]])
    return {tagName: "CIRCLE", isConnected: true, getAttribute: key => attrs.get(key) ?? null,
      setAttribute: (key, value) => attrs.set(key, String(value))}
  }
  const from = element("99"), to = element("42")
  assert.equal(preserveActorAttributes(from, to), false)
  assert.equal(to.getAttribute("position"), "42")
})

test("initialization fences prior sessions and pending control replies", () => {
  const events = new Map(), replies = []
  const root = {getAttribute: () => null, querySelectorAll: () => [], contains: () => true,
    addEventListener() {}, removeEventListener() {}}
  const hook = {el: root, handleEvent(name, cb) { events.set(name, cb); return name },
    removeHandleEvent(name) { events.delete(name) },
    pushEvent(name, payload, cb) { if (name === "lush:actor_sample") replies.push(cb) }}
  const lifecycle = createLushActorHook()
  lifecycle.mounted.call(hook)
  try {
    const init = events.get("lush:actor_runtime_initialized")
    const receiveEvent = events.get("lush:actor_snapshot")
    init({session})
    const controls = {move: {type: "keyboard", inputs: [{actor: "pilot", serial: serial(1), kind: "attribute", name: "x"}]}}
    receiveEvent(sample("pilot", serial(1), 10, true, {controls}))
    assert.equal(hook._lushActor.reportLogicalInput("pilot", "move", {kind: "attribute", name: "x", change_rate: 1}), true)
    assert.equal(typeof replies[0], "function")
    init({session: nextSession})
    receiveEvent(sample("pilot", serial(1, nextSession), 30, true))
    receiveEvent(sample("pilot", serial(2), 99, true))
    events.get("lush:actor_removed")({actor: "pilot", serial: serial(1)})
    replies[0]({accepted: false, sample: sample("pilot", serial(1), 99)})
    assert.equal(hook._lushActor.actorAdapter.getState("pilot", 1000).values.x, 30)
    init({session: nextSession})
    assert.equal(hook._lushActor.actorAdapter.getState("pilot", 1000).values.x, 30)
  } finally { lifecycle.destroyed.call(hook) }
})

test("a delayed control reply cannot advance the replacement's control sequence", () => {
  const previousWindow = globalThis.window
  globalThis.window = {}
  const events = new Map(), requests = []
  const root = {getAttribute: () => null, querySelectorAll: () => [], contains: () => true,
    addEventListener() {}, removeEventListener() {}}
  const hook = {el: root, handleEvent(name, cb) { events.set(name, cb); return name },
    removeHandleEvent(name) { events.delete(name) },
    pushEvent(name, payload, cb) { if (name === "lush:control_trigger") requests.push({payload, cb}) }}
  const lifecycle = createLushActorHook()
  lifecycle.mounted.call(hook)
  try {
    events.get("lush:actor_runtime_initialized")({session})
    const receiveEvent = events.get("lush:actor_snapshot")
    const course = {id: "move", repeat: false, steps: [{completion: "all", actions: [
      {attribute: "x", factors: {add: 10, milliseconds: 1000}, options: {}},
    ]}]}
    const controls = identity => ({cycle: {type: "trigger", inputs: [], input_index: 0,
      course_id_prefix: "cycle", courses: [{actor: "pilot", serial: identity, definition: course}]}})
    receiveEvent(sample("pilot", serial(1), 10, true, {controls: controls(serial(1))}))
    assert.equal(window.LushView.controls.trigger("cycle", {within: root}), true)
    assert.equal(requests[0].payload.serial, serial(1))
    events.get("lush:actor_removed")({actor: "pilot", serial: serial(1)})
    receiveEvent(sample("pilot", serial(2), 42, true, {controls: controls(serial(2))}))
    requests[0].cb({accepted: true, control: "cycle", input_index: 999, actor: "pilot",
      sample: sample("pilot", serial(1), 99)})
    assert.equal(window.LushView.controls.trigger("cycle", {within: root}), true)
    assert.equal(requests[1].payload.input_index, 2)
    assert.equal(requests[1].payload.serial, serial(2))
    assert.equal(hook._lushActor.actorAdapter.getState("pilot").values.x >= 42, true)
  } finally {
    lifecycle.destroyed.call(hook)
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test("actor churn retains only active actors and fixed-size allocation bookkeeping", () => {
  const runtime = createActorAdapter()
  runtime.reset(session)
  for (let n = 1; n <= 5000; n++) {
    assert.equal(receive(runtime, sample(`remote/${n}`, serial(n), n, true)).accepted, true)
    assert.equal(runtime.removeActor(`remote/${n}`, serial(n)), true)
    assert.equal(runtime.getControlDependents(`remote/${n}`).length, 0)
    assert.equal(runtime.createActor(`local/${n}`, config(0), {nowMs: 1000}).accepted, true)
    assert.equal(runtime.removeActor(`local/${n}`), true)
  }
  assert.deepEqual(runtime.listActors(), [])
  assert.equal(receive(runtime, sample("remote/1", serial(1), 99, true)).accepted, false)
})

test("smooth correction consumes same-course samples without losing control dependencies", () => {
  const runtime = createActorAdapter()
  runtime.reset(session)
  const course = {id: "move", started_at: 1000, origin: {x: 0}, repeat: false,
    steps: [{completion: "all", actions: [{attribute: "x", factors: {target: 0, milliseconds: 1000}, options: {}}]}]}
  const initial = sample("pilot", serial(1), 0, true, {course, correction: "smooth"})
  assert.equal(receive(runtime, initial).accepted, true)
  const controls = {move: {type: "keyboard", inputs: [{actor: "pilot", serial: serial(1), kind: "attribute", name: "x"}]}}
  const update = runtime.receiveSnapshot({...initial, created: false, sampled_at_ms: 1100, values: {x: 10}, controls},
    {clientNowMs: 1100, serverMinusClientMs: 0})
  assert.equal(update.accepted, true)
  assert.ok(runtime.getControls("pilot").move)
  assert.deepEqual(runtime.getControlDependents("pilot"), [{actor: "pilot", names: ["move"]}])
  assert.equal(runtime.removeActor("pilot", serial(1)), true)
  assert.deepEqual(runtime.getControlDependents("pilot"), [])
})
