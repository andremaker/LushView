import assert from "node:assert/strict"
import {mock} from "node:test"
import {logicalMotion, previewLinearAction, resolveLinearActionPreview} from "../../priv/static/assets/js/lush_renderer.js"
import {createLushKeyboardVectorsHook} from "../../priv/static/assets/js/lush_keyboard_vectors.js"

const documentListeners = new Map()
const windowListeners = new Map()
globalThis.document = {
  addEventListener(name, listener) { documentListeners.set(name, listener) },
  removeEventListener(name) { documentListeners.delete(name) },
}
globalThis.window = {
  addEventListener(name, listener) { windowListeners.set(name, listener) },
  removeEventListener(name) { windowListeners.delete(name) },
}
globalThis.CustomEvent = class {
  constructor(type, {detail, bubbles = false} = {}) {
    this.type = type
    this.detail = detail
    this.bubbles = bubbles
  }
}

const rootListeners = new Map()
const schemeListeners = new Map()
const scheme = {value: "arrows"}
const targetAttributes = new Map([
  ["lush-extrapolate", "cx cy"],
  ["lush-extrapolate-with", "data-vx data-vy"],
  ["lush-bounds", "cx:40:360 cy:150:150"],
  ["lush-reconcile-policy", "client-responsive"],
  ["lush-reconcile-snap-window-ms", "500"],
  ["cx", "40"],
  ["cy", "150"],
  ["data-vx", "0"],
  ["data-vy", "0"],
])
const target = {
  id: "motion-circle",
  getAttribute(name) { return targetAttributes.get(name) ?? null },
}
const root = {
  id: "view-root",
  dataset: {keyTarget: "motion-circle", keySpeed: "180"},
  contains(element) { return element === this || element?.insideRoot === true },
  querySelector(selector) { return selector === "[data-key-scheme]" ? scheme : null },
  querySelectorAll(selector) { return selector === "[id]" ? [target] : [] },
  addEventListener(name, listener) {
    if (!rootListeners.has(name)) rootListeners.set(name, new Set())
    rootListeners.get(name).add(listener)
  },
  removeEventListener(name, listener) { rootListeners.get(name)?.delete(listener) },
  dispatchEvent(event) {
    for (const listener of rootListeners.get(event.type) || []) listener(event)
    return true
  },
}
Object.assign(scheme, {
  addEventListener(name, listener) { schemeListeners.set(name, listener) },
  removeEventListener(name) { schemeListeners.delete(name) },
})
const events = []
const replies = []
const previews = []
const resolutions = []
const hook = {
  el: root,
  pushEvent(name, payload, callback) {
    events.push({name, payload})
    replies.push(callback)
  },
}
const lifecycle = createLushKeyboardVectorsHook({
  previewLinearAction(element, id, velocity, positionTimestampMs, baseSpeed) {
    previews.push({element, id, velocity, positionTimestampMs, baseSpeed})
    return true
  },
  resolveLinearActionPreview(element, id, accepted) { resolutions.push({element, id, accepted}) },
})
lifecycle.mounted.call(hook)

function key(name, code, element = {insideRoot: true}) {
  let prevented = false
  documentListeners.get(name)({code, target: element, preventDefault() { prevented = true }})
  return prevented
}

assert.equal(key("keydown", "ArrowUp"), true)
assert.deepEqual(events.at(-1).payload.velocity, [0, -180])
assert.equal(events.at(-1).payload.action, "linear")
assert.deepEqual(events.at(-1).payload.position, [40, 150], "keyboard requests report the bounded logical position")
assert.deepEqual(events.at(-1).payload.bounds, [[40, 360], [150, 150]])
assert.deepEqual(previews.at(-1), {
  element: target,
  id: events.at(-1).payload.id,
  velocity: [0, -180],
  positionTimestampMs: events.at(-1).payload.position_timestamp_ms,
  baseSpeed: 180,
})
assert.equal(replies.length, 1, "the local preview starts before any server acknowledgement")
replies.at(-1)({id: events.at(-1).payload.id, accepted: true})
root.dispatchEvent(new CustomEvent("lush:action:handoff", {detail: {id: events.at(-1).payload.id}}))
assert.equal(resolutions.at(-1).accepted, true)

assert.equal(key("keydown", "ArrowRight"), true)
assert.ok(Math.abs(events.at(-1).payload.velocity[0] - Math.SQRT1_2 * 180) < 1e-9)
assert.ok(Math.abs(events.at(-1).payload.velocity[1] + Math.SQRT1_2 * 180) < 1e-9)
key("keyup", "ArrowUp")
assert.deepEqual(events.at(-1).payload.velocity, [180, 0])
assert.equal(resolutions.at(-1).accepted, false, "a new vector replaces the previous pending preview")
key("keyup", "ArrowRight")
assert.equal(events.at(-1).payload.action, "stop")
assert.equal("velocity" in events.at(-1).payload, false)
assert.deepEqual(events.at(-1).payload.position, [40, 150], "stop reports the position at the boundary")
assert.deepEqual(events.at(-1).payload.bounds, [[40, 360], [150, 150]])
replies.at(-1)({id: events.at(-1).payload.id, accepted: false})
assert.equal(resolutions.at(-1).accepted, false, "rejected input rolls its preview back")

const eventsBeforeBodyFocus = events.length
assert.equal(key("keydown", "ArrowDown", {tagName: "BODY"}), true)
assert.deepEqual(events.at(-1).payload.velocity, [0, 180])
key("keyup", "ArrowDown", {tagName: "BODY"})
assert.equal(events.at(-1).payload.action, "stop")

const eventsBeforeEditableFocus = events.length
assert.equal(key("keydown", "ArrowLeft", {tagName: "INPUT"}), false)
assert.equal(events.length, eventsBeforeEditableFocus, "focused form fields keep their arrow keys")

scheme.value = "wasd"
schemeListeners.get("change")()
key("keydown", "KeyW")
assert.deepEqual(events.at(-1).payload.velocity, [0, -180])
windowListeners.get("blur")()
assert.equal(events.at(-1).payload.action, "stop", "blur clears held keys")
assert.equal(documentListeners.size, 2)
lifecycle.destroyed.call(hook)
assert.equal(documentListeners.size, 0)
assert.equal(windowListeners.size, 0)
assert.equal(rootListeners.get("lush:action:handoff").size, 0)

const noTargetRoot = {
  id: "linear-demo-root",
  dataset: {},
  contains(element) { return element?.insideRoot === true },
  querySelector() { return null },
  querySelectorAll() { return [target] },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return true },
}
const eventsBeforeNoTarget = events.length
const noTargetHook = {
  el: noTargetRoot,
  pushEvent(name, payload) { events.push({name, payload}) },
}
lifecycle.mounted.call(noTargetHook)
let noTargetPrevented = false
documentListeners.get("keydown")({
  code: "ArrowUp",
  target: {insideRoot: true},
  preventDefault() { noTargetPrevented = true },
})
assert.equal(noTargetPrevented, false, "a view without a keyboard target must not intercept arrows")
assert.equal(events.length, eventsBeforeNoTarget, "a view without a keyboard target sends no action")
lifecycle.destroyed.call(noTargetHook)

const missingSpeedRoot = {...root, dataset: {keyTarget: "motion-circle"}}
const missingSpeedHook = {el: missingSpeedRoot, pushEvent() { assert.fail("invalid speed must stop hook setup") }}
assert.throws(
  () => lifecycle.mounted.call(missingSpeedHook),
  /positive base speed/,
  "keyboard movement cannot fall back to an implicit speed",
)

{
  const clock = mock.method(performance, "now", () => 1000)
  globalThis.requestAnimationFrame = () => 1
  target.setAttribute = (name, value) => targetAttributes.set(name, value)
  const runtime = createLushKeyboardVectorsHook({previewLinearAction, resolveLinearActionPreview})
  runtime.mounted.call(hook)
  try {
    key("keydown", "ArrowRight")
    clock.mock.mockImplementation(() => 1100)
    target.setAttribute("cx", "999")
    key("keyup", "ArrowRight")
    assert.deepEqual(events.at(-1).payload.position, [58, 150])
    assert.deepEqual(logicalMotion(target, 1500).position, [58, 150],
      "release before the first frame and acknowledgement preserves the logical endpoint")
  } finally {
    runtime.destroyed.call(hook)
    clock.mock.restore()
  }
}

console.log("Keyboard vectors, local previews, release handling, and missing-target isolation passed")
