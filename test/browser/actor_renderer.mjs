import {fixtureSerial, stampComposition} from "./support/actor_protocol.js"
import assert from "node:assert/strict"
import {mock} from "node:test"
import {createActorAdapter} from "./support/actor_protocol.js"
import {createActorRenderer as createRuntimeRenderer, preserveActorAttributes} from "../../priv/static/assets/js/lush_actor_renderer.js"
import {createLushActorHook} from "./support/actor_protocol.js"

function createActorRenderer(options) {
  return createRuntimeRenderer({getActorSerial: () => fixtureSerial, ...options})
}

function boundElement(actor, bindings, attrs = {}) {
  return {
    tagName: "CIRCLE",
    isConnected: true,
    attrs: new Map(Object.entries({
      "data-lush-actor": actor,
      "data-lush-serial": fixtureSerial,
      "data-lush-bindings": JSON.stringify(bindings),
      ...attrs,
      ...(attrs["data-lush-compositions"] ? {"data-lush-compositions": stampComposition(attrs["data-lush-compositions"])} : {}),
    })),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null },
    setAttribute(name, value) { this.attrs.set(name, name === "data-lush-compositions" ? stampComposition(value) : String(value)) },
  }
}

function bindingRoot(elements) {
  return {querySelectorAll(selector) {
    return selector.includes("data-lush-actor") ? elements.filter(element => element.isConnected) : []
  }}
}


{
  const target = boundElement("pilot", {}, {
    position: "0 1.65 0",
    "data-lush-compositions": JSON.stringify({
      position: [
        {actor: "pilot", attribute: "x"},
        " ",
        {value: 1.65},
        " ",
        {actor: "camera", attribute: "z"},
      ],
    }),
  })
  let values = {pilot: {x: 2}, camera: {z: -4}}
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: actor => ({values: values[actor], changeRates: {x: 0, z: 0}}),
  })
  renderer.render("pilot", 100)
  assert.equal(target.getAttribute("position"), "2 1.65 -4",
    "compositions write the whole attribute from multiple actors and LiveView values")
  target.setAttribute("data-lush-compositions", JSON.stringify({
    position: [
      {actor: "pilot", attribute: "x"},
      " ",
      {value: 2.1},
      " ",
        {actor: "camera", attribute: "z"},
    ],
  }))
  values = {pilot: {x: 3}, camera: {z: -5}}
  renderer.refresh(200)
  assert.equal(target.getAttribute("position"), "3 2.1 -5",
    "refresh picks up patched LiveView composition values and actor dependencies")
  values.camera.z = -6
  renderer.render("camera", 300)
  assert.equal(target.getAttribute("position"), "3 2.1 -6",
    "an update to any referenced actor recomposes the complete target attribute")
  renderer.destroy()
}

{
  const target = boundElement("pilot", {x: "data-x"}, {"data-x": "0"})
  let frame
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frame = null }
  const updates = []
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: (_actor, now) => ({values: {x: now / 1000}, changeRates: {x: 1}}),
    onBindingUpdate: update => updates.push(update),
  })
  renderer.render("pilot", 1000)
  frame(2000)
  assert.deepEqual(updates.map(({element, actor, attribute, binding, value}) =>
    ({element, actor, attribute, binding, value})), [
    {element: target, actor: "pilot", attribute: "x", binding: "data-x", value: 1},
    {element: target, actor: "pilot", attribute: "x", binding: "data-x", value: 2},
  ], "binding updates notify consumers on initial render and animation frames")
  renderer.render("pilot", 2000)
  assert.equal(updates.length, 2, "unchanged bindings do not trigger notifications")
  renderer.destroy()
}

{
  const target = boundElement("pilot", {x: "data-x"}, {"data-x": "0"})
  const events = []
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: () => ({values: {x: 2}, changeRates: {x: 0}}),
    beforeUpdate: update => { events.push(["before", target.getAttribute("data-x"), update.value]) },
    onUpdate: update => events.push(["after", target.getAttribute("data-x"), update.value]),
  })
  renderer.render("pilot", 1000)
  assert.deepEqual(events, [["before", "0", 2], ["after", "2", 2]])
  renderer.destroy()
}

{
  const target = boundElement("pilot", {x: "data-x"}, {"data-x": "0"})
  const events = []
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: () => ({values: {x: 3}, changeRates: {x: 0}}),
    beforeUpdate: update => { events.push(update.value); return false },
    onUpdate: () => events.push("after"),
  })
  renderer.render("pilot", 1000)
  assert.equal(target.getAttribute("data-x"), "0")
  assert.deepEqual(events, [3], "false lets an interceptor handle the write and suppresses the default update")
  renderer.destroy()
}

{
  let frame
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frame = null }
  const position = {x: 0, y: 1.65, z: 0}
  const target = boundElement("pilot", {x: {component: "position", axis: "x"}})
  target.getAttribute = name => name === "position" ? position : target.attrs.get(name) ?? null
  const updates = []
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: (_actor, now) => ({values: {x: now / 1000}, changeRates: {x: 1}}),
    beforeUpdate: update => { position.x = update.value; updates.push(update.value); return false },
  })
  renderer.render("pilot", 0)
  assert.equal(typeof frame, "function", "moving component schedules a frame even when initially unchanged")
  frame(1000)
  assert.deepEqual(updates, [1])
  assert.deepEqual(position, {x: 1, y: 1.65, z: 0})
  renderer.destroy()
}

{
  const source = boundElement("pilot", {x: "cx"}, {cx: "14.25"})
  const target = boundElement("pilot", {x: "cx"}, {cx: "12"})
  assert.equal(preserveActorAttributes(source, target), true)
  assert.equal(target.getAttribute("cx"), "14.25",
    "LiveView patches keep the current presentation for matching actor bindings")

  const changedBinding = boundElement("pilot", {x: "data-x"}, {"data-x": "12"})
  assert.equal(preserveActorAttributes(source, changedBinding), false,
    "a changed binding remains under the new LiveView output")

  const otherActor = boundElement("camera", {x: "cx"}, {cx: "12"})
  assert.equal(preserveActorAttributes(source, otherActor), false,
    "an element owned by another actor is not overwritten")

  const composition = JSON.stringify({position: [{actor: "pilot", attribute: "x"}, " ", {value: "1"}]})
  const composedFrom = boundElement(null, {}, {position: "14.25 1", "data-lush-compositions": composition})
  const composedTo = boundElement(null, {}, {position: "12 1", "data-lush-compositions": composition})
  assert.equal(preserveActorAttributes(composedFrom, composedTo), true)
  assert.equal(composedTo.getAttribute("position"), "14.25 1",
    "LiveView patches preserve inferred compositions without a redundant actor attribute")
}

{
  const from = boundElement(null, {}, {
    position: "4 5",
    "data-lush-compositions": JSON.stringify({
      position: [{actor: "pilot", attribute: "x"}, " ", {value: "5"}],
    }),
  })
  const patched = boundElement(null, {}, {
    position: "4 9",
    "data-lush-compositions": JSON.stringify({
      position: [{actor: "pilot", attribute: "x"}, " ", {value: "9"}],
    }),
  })

  assert.equal(preserveActorAttributes(from, patched), false,
    "a changed ordinary LiveView value changes composition metadata and is not preserved as stale actor output")
  assert.equal(patched.getAttribute("position"), "4 9",
    "the LiveView patch supplies the new non-Lush value")
}

{
  let observerCallback
  let observedOptions
  let disconnected = false
  class TestMutationObserver {
    constructor(callback) { observerCallback = callback }
    observe(_root, options) { observedOptions = options }
    disconnect() { disconnected = true }
  }

  const elements = []
  const root = {
    nodeType: 1,
    ownerDocument: {defaultView: {MutationObserver: TestMutationObserver}},
    matches() { return false },
    contains(element) { return elements.includes(element) && element.isConnected },
    querySelectorAll(selector) {
      return selector.includes("data-lush-actor") ? elements.filter(element => element.isConnected) : []
    },
  }
  let value = 7
  const inserted = boundElement("pilot", {x: "cx"}, {cx: "0"})
  const renderer = createActorRenderer({
    root,
    getActorState: () => ({values: {x: value}, changeRates: {x: 0}}),
  })

  assert.deepEqual(observedOptions, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-lush-actor", "data-lush-serial", "data-lush-bindings", "data-lush-compositions"],
  })
  elements.push(inserted)
  observerCallback([{type: "childList", addedNodes: [inserted]}])
  assert.equal(inserted.getAttribute("cx"), "7",
    "a component inserted by a LiveView patch is registered and rendered")

  elements.splice(elements.indexOf(inserted), 1)
  inserted.isConnected = false
  value = 11
  observerCallback([{type: "childList", removedNodes: [inserted]}])
  assert.equal(inserted.getAttribute("cx"), "7",
    "a component removed by a LiveView patch is no longer rendered")

  renderer.destroy()
  assert.equal(disconnected, true, "renderer teardown disconnects its DOM observer")
}

{
  const writes = []
  const target = {
    tagName: "A-ENTITY",
    isConnected: true,
    attrs: new Map([
      ["data-lush-actor", "camera"],
      ["data-lush-serial", fixtureSerial],
      ["data-lush-bindings", JSON.stringify({
        yaw: {component: "rotation", axis: "y"},
        radius: {component: "position", axis: "z"},
      })],
    ]),
    components: {rotation: {x: 0.1, y: 0, z: 0.2}, position: {x: 1, y: 2, z: 0}},
    getAttribute(name) { return this.components[name] ?? this.attrs.get(name) ?? null },
    setAttribute(...args) { writes.push(args) },
  }
  const adapter = createActorAdapter()
  adapter.attachActor("camera", {
    values: {yaw: 1.25, radius: 6}, changeRates: {yaw: 0, radius: 0}, sampledAtMs: 10,
  })
  const renderer = createActorRenderer({
    root: bindingRoot([target]),
    getActorState: (actor, now) => adapter.getState(actor, now),
  })

  renderer.render("camera", 10)
  assert.deepEqual(writes, [
    ["rotation", "y", 1.25],
    ["position", "z", 6],
  ], "A-Frame component bindings update individual transform axes without replacing the component")
  renderer.destroy()
}

{
  const first = boundElement("pilot", {x: "cx", opacity: "opacity"}, {cx: "0", opacity: "0"})
  const second = boundElement("pilot", {x: "data-x"}, {"data-x": "0"})
  const disconnected = boundElement("pilot", {x: "cx"}, {cx: "before"})
  disconnected.isConnected = false
  const elements = [first, second, disconnected]
  const root = bindingRoot(elements)
  const adapter = createActorAdapter()
  adapter.attachActor("pilot", {
    values: {x: 10, opacity: 0.5},
    changeRates: {x: 2, opacity: 0.1},
    boundaries: {x: [0, 11], opacity: [0, 1]},
    sampledAtMs: 1000,
  })

  let frameCallback
  let frameId = 0
  let canceled = []
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return ++frameId }
  globalThis.cancelAnimationFrame = id => { canceled.push(id); frameCallback = null }
  const runFrame = at => {
    const callback = frameCallback
    frameCallback = null
    assert.equal(typeof callback, "function")
    callback(at)
  }

  const renderer = createActorRenderer({root, getActorState: (actor, now) => adapter.getState(actor, now)})
  renderer.render("pilot", 1000)
  assert.equal(first.getAttribute("cx"), "10")
  assert.equal(first.getAttribute("opacity"), "0.5")
  assert.equal(second.getAttribute("data-x"), "10",
    "multiple component roots can bind the same actor independently")

  runFrame(1500)
  assert.equal(first.getAttribute("cx"), "11",
    "the renderer advances through the actor runtime and applies attribute boundaries")
  assert.equal(first.getAttribute("opacity"), "0.55",
    "numeric attributes keep scalar formatting without pixel units or coordinate rounding")
  assert.equal(disconnected.getAttribute("cx"), "before",
    "disconnected component roots are ignored")
  assert.ok(frameCallback, "active rates keep the library frame scheduler running")

  runFrame(6000)
  assert.equal(first.getAttribute("opacity"), "1")
  assert.equal(frameCallback, null,
    "the scheduler stops after all mapped rates are stopped at their bounds")
  assert.equal(adapter.getState("pilot", 6000).values.x, 11,
    "DOM output does not feed back into logical actor values")
  renderer.destroy()
  assert.equal(canceled.length, 0, "completed schedules require no cancellation")
}

{
  let frameCallback = null
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }

  const root = boundElement("pilot", {x: "cx"}, {cx: "0"})
  root.matches = selector => selector === "[data-lush-actor]"
  root.querySelectorAll = () => []

  const renderer = createActorRenderer({
    root,
    getActorState: () => ({values: {x: 5}, changeRates: {x: 2, unbound: 100}}),
  })
  renderer.render("pilot", 0)

  assert.equal(root.getAttribute("cx"), "5", "the hook root itself can carry an actor binding")
  assert.ok(frameCallback, "a moving mapped attribute schedules animation frames")
  renderer.destroy()
  assert.equal(frameCallback, null, "destroy cancels the pending frame")
}

{
  let frameCallback = null
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }

  const target = boundElement("pilot", {x: "cx"}, {cx: "0", "data-x": "server"})
  const root = bindingRoot([target])
  const renderer = createActorRenderer({
    root,
    getActorState: () => ({values: {x: 7, unbound: 0}, changeRates: {x: 0, unbound: 100}}),
  })

  renderer.render("pilot", 0)
  assert.equal(target.getAttribute("cx"), "7")
  assert.equal(frameCallback, null,
    "an unmapped moving value does not keep the renderer frame loop active")

  target.setAttribute("cx", "3")
  target.setAttribute("data-lush-bindings", JSON.stringify({x: "data-x"}))
  renderer.refresh(10)
  assert.equal(target.getAttribute("data-x"), "7",
    "refresh applies a changed binding from the current actor state")
  assert.equal(target.getAttribute("cx"), "3",
    "refresh leaves attributes removed from the binding map at their patched value")
  renderer.destroy()
}

{
  let frameCallback = null
  let active = true
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }

  const target = boundElement("pilot", {x: "cx"}, {cx: "5"})
  const root = bindingRoot([target])
  const renderer = createActorRenderer({
    root,
    getActorState: () => ({values: {x: 5}, changeRates: {x: 0}, courseActive: active}),
  })

  renderer.render("pilot", 0)
  assert.ok(frameCallback, "an active timed course keeps frames scheduled during a zero-rate step")
  const firstFrame = frameCallback
  frameCallback = null
  firstFrame(16)
  assert.ok(frameCallback, "a course with future steps keeps the frame loop alive")

  active = false
  const finalFrame = frameCallback
  frameCallback = null
  finalFrame(32)
  assert.equal(frameCallback, null, "the frame loop stops when the course completes")
  renderer.destroy()
}

{
  const adapter = createActorAdapter()
  const target = boundElement("pilot", {x: "cx"}, {cx: "0"})
  const root = bindingRoot([target])
  let frameCallback = null
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }

  const renderer = createActorRenderer({root, getActorState: (actor, now) => adapter.getState(actor, now)})
  const snapshot = (course, sampledAt, value, rate) => ({
    actor: "pilot",
    sampled_at_ms: sampledAt,
    values: {x: value},
    change_rates: {x: rate},
    change_rate_bases: {x: 100},
    boundaries: {x: [0, 100]},
    vectors: {},
    reconciliation: "server_authoritative",
    course,
  })
  const course = {
    id: "moving",
    started_at: 0,
    origin: {x: 0},
    repeat: false,
    steps: [{actions: [{attribute: "x", factors: {add: 100, milliseconds: 1_000}, options: {}}], completion: "all"}],
  }

  adapter.receiveSnapshot(snapshot(course, 0, 0, 100), {clientNowMs: 0})
  renderer.render("pilot", 0)
  assert.ok(frameCallback, "an active course starts the renderer frame loop")

  adapter.receiveSnapshot(snapshot(null, 100, 10, 100), {clientNowMs: 100})
  renderer.render("pilot", 100)
  const finalFrame = frameCallback
  frameCallback = null
  finalFrame(116)
  assert.equal(frameCallback, null, "course removal stops RAF scheduling")
  assert.equal(target.getAttribute("cx"), "10")
  assert.equal(adapter.getState("pilot", 200).values.x, 10,
    "course removal holds the corrected value instead of resuming rate extrapolation")
  renderer.destroy()
}

{
  const target = boundElement("pilot", {x: "cx"}, {cx: "0"})
  const listeners = new Map()
  const owner = {getAttribute() { return null }}
  const root = {
    id: "actor-view",
    parentElement: owner,
    getAttribute() { return null },
    addEventListener(name, callback) { listeners.set(name, callback) },
    removeEventListener(name) { listeners.delete(name) },
    contains(element) { return element === this || element === target },
    querySelectorAll(selector) {
      if (selector.includes("data-lush-actor")) return [target]
      return []
    },
    querySelector() { return null },
    insertAdjacentElement() {},
  }
  const handlers = new Map()
  const originalWindow = globalThis.window
  globalThis.window = {}
  let frameCallback
  let frameId = 0
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return ++frameId }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }
  let now = 1000
  const clock = mock.method(performance, "now", () => now)
  const pushed = []
  const publicUpdates = []
  let publicInterface
  const hook = {
    el: root,
    handleEvent(name, callback) { handlers.set(name, callback); return name },
    removeHandleEvent(name) { handlers.delete(name) },
    pushEvent(name, payload, callback) {
      pushed.push({name, payload})
      callback?.({server_time_ms: now})
    },
  }
  const bindingUpdates = []
  const lifecycle = createLushActorHook({
    onBindingUpdate: update => bindingUpdates.push(update),
    bindingRegistry: () => [
      {element: target, actor: "pilot", bindings: {x: "cx"}},
      ...(registryEnabled ? [{element: registeredTarget, actor: "pilot", bindings: {x: "cz"}}] : []),
    ],
  })
  try {
    lifecycle.mounted.call(hook)
    publicInterface = globalThis.window.LushView
    const unsubscribe = publicInterface.events.on("actor:update", event => publicUpdates.push(event))
    handlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1000, values: {x: 4}, change_rates: {x: 3},
      uncontrolled_change_rates: {x: 3}, change_rate_bases: {x: 3}, boundaries: {x: [0, 10]},
      vectors: {movement: ["x"]}, reconciliation: "server_authoritative",
      controls: {
        arrows: {
          type: "keyboard", enabled: true, resume_held_keys: true,
          inputs: [{actor: "pilot", kind: "vector", name: "movement"}],
        },
      },
      control_inputs: {},
    })
    const publicActor = publicInterface.actors.get("pilot", {within: root})
    assert.equal(publicActor.state.values.x, 4,
      "the window API exposes the logical actor sample without DOM metadata")
    assert.deepEqual(publicActor.config.boundaries, {x: [0, 10]})
    assert.equal(publicActor.server.sample.sampled_at_ms, 1000)
    assert.equal(publicUpdates.length, 1)
    assert.equal(hook._lushActor.reportLogicalInput("pilot", "arrows", {
      kind: "vector", name: "movement", fractions: {x: 1},
    }), true)
    const updatedActor = publicInterface.actors.get("pilot", {within: root})
    assert.equal(updatedActor.state.changeRates.x, 6)
    assert.equal(updatedActor.lastLogicalInput.control, "arrows")
    assert.equal(publicUpdates.length, 2,
      "local control changes also notify public interface subscribers")
    unsubscribe()
    assert.equal(target.getAttribute("cx"), "4",
      "actor snapshots automatically render without an application callback")
    frameCallback(1500)
    assert.equal(target.getAttribute("cx"), "7")
    assert.deepEqual(bindingUpdates.map(update => update.value), [4, 7],
      "hook forwards binding update notifications for snapshots and animation frames")
    assert.equal(pushed.some(event => event.name === "lush:actor_sample"), true,
      "accepted local control input is still reported to the server")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
  assert.equal(publicInterface.actors.get("pilot", {within: root}), null,
    "destroyed LiveView roots are removed from the public interface")
  assert.equal(frameCallback, null, "hook teardown cancels the library actor renderer")
}

console.log("Actor component binding and automatic rendering checks passed")
