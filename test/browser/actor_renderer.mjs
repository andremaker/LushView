import assert from "node:assert/strict"
import {mock} from "node:test"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"
import {createActorRenderer} from "../../priv/static/assets/js/lush_actor_renderer.js"
import {createLushActionsHook} from "../../priv/static/assets/js/lush_actions.js"
import {preserveAnimationAttributes} from "../../priv/static/assets/js/lush_renderer.js"

function boundElement(actor, bindings, attrs = {}) {
  return {
    tagName: "CIRCLE",
    isConnected: true,
    attrs: new Map(Object.entries({
      "data-lush-actor": actor,
      "data-lush-bindings": JSON.stringify(bindings),
      ...attrs,
    })),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null },
    setAttribute(name, value) { this.attrs.set(name, String(value)) },
  }
}

function bindingRoot(elements) {
  return {querySelectorAll(selector) {
    return selector === "[data-lush-actor]" ? elements.filter(element => element.isConnected) : []
  }}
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
  const source = boundElement("pilot", {x: "cx"}, {cx: "14.25"})
  const target = boundElement("pilot", {x: "cx"}, {cx: "12"})
  preserveAnimationAttributes(source, target, 1500)
  assert.equal(target.getAttribute("cx"), "14.25",
    "LiveView patch preservation keeps the current actor presentation until the next logical frame")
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
      if (selector === "[data-lush-actor]") return [target]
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
  const lifecycle = createLushActionsHook({previewLinearAction() {}, resolveLinearActionPreview() {}})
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
    assert.equal(hook._lushActions.reportControlInput("pilot", "arrows", {
      kind: "vector", name: "movement", fractions: {x: 1},
    }), true)
    const updatedActor = publicInterface.actors.get("pilot", {within: root})
    assert.equal(updatedActor.state.changeRates.x, 6)
    assert.equal(updatedActor.lastInput.control, "arrows")
    assert.equal(publicUpdates.length, 2,
      "local control changes also notify public interface subscribers")
    unsubscribe()
    assert.equal(target.getAttribute("cx"), "4",
      "actor snapshots automatically render without an application callback")
    frameCallback(1500)
    assert.equal(target.getAttribute("cx"), "7")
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
