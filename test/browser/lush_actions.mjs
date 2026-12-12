import assert from "node:assert/strict"
import {mock} from "node:test"
import {createLushActionsHook} from "../../priv/static/assets/js/lush_actions.js"

function element(id, attributes = {}, parentElement = null) {
  return {
    id,
    parentElement,
    attrs: new Map(Object.entries(attributes)),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null },
    setAttribute(name, value) { this.attrs.set(name, String(value)) },
    removeAttribute(name) { this.attrs.delete(name) },
    closest(selector) {
      let current = this
      while (current) {
        if (selector === "[lush-click]" && current.getAttribute("lush-click") !== null) return current
        if (selector === "[data-phx-session], [data-phx-main]" &&
            (current.getAttribute("data-phx-session") !== null || current.getAttribute("data-phx-main") !== null)) {
          return current
        }
        current = current.parentElement
      }
      return null
    },
    matches(selector) { return selector === ":disabled" && this.getAttribute("disabled") !== null },
  }
}

function rootWith(control, target) {
  const owner = element("liveview-container", {"data-phx-session": "outer-session"})
  const root = element("view-root", {}, owner)
  const listeners = new Map()
  control.parentElement = root
  target.parentElement = root
  Object.assign(root, {
    addEventListener(name, listener) { listeners.set(name, listener) },
    removeEventListener(name) { listeners.delete(name) },
    contains(node) {
      for (let current = node; current; current = current.parentElement) {
        if (current === this) return true
      }
      return false
    },
    querySelectorAll(selector) {
      if (selector === "[data-lush-action-course]") return target.getAttribute("data-lush-action-course") ? [target] : []
      return [target]
    },
    querySelector() { return null },
    click(event) { listeners.get("click")(event) },
    handoff(id) { listeners.get("lush:action:handoff")({detail: {id}}) },
    listeners,
    owner,
  })
  return root
}

const control = element("launch", {
  "lush-click": "linear",
  "lush-target": "orb",
  "lush-velocity": "120, -30",
})
const target = element("orb", {"lush-extrapolate": "cx cy", cx: "12", cy: "18"})
const root = rootWith(control, target)
const sent = []
const previews = []
const resolutions = []
let reply
const hook = {
  el: root,
  pushEvent(name, payload, callback) {
    sent.push({name, payload})
    reply = callback
  },
}
const lifecycle = createLushActionsHook({
  previewLinearAction(...args) { previews.push(args); return true },
  resolveLinearActionPreview(...args) { resolutions.push(args) },
})
lifecycle.mounted.call(hook)
assert.equal(root.listeners.size, 2, "one click and one handoff listener are registered")
lifecycle.mounted.call(hook)
assert.equal(root.listeners.size, 2, "remount replaces listeners instead of duplicating them")
let prevented = false
root.click({
  target: control,
  button: 0,
  defaultPrevented: false,
  preventDefault() { prevented = true },
})
assert.equal(prevented, true)
assert.equal(sent.length, 1)
assert.equal(sent[0].name, "lush:action")
assert.equal(sent[0].payload.action, "linear")
assert.equal(sent[0].payload.target, "orb")
assert.deepEqual(sent[0].payload.velocity, [120, -30])
assert.deepEqual(sent[0].payload.position, [12, 18])
assert.ok(Number.isFinite(sent[0].payload.position_timestamp_ms))
assert.equal(sent[0].payload.position_age_ms, 0)
assert.equal(previews.length, 1)

const nestedView = element("nested-liveview", {"data-phx-main": ""}, root)
const nestedControl = element("nested-launch", {
  "lush-click": "linear",
  "lush-target": "nested-orb",
  "lush-velocity": "120 0",
}, nestedView)
const sentBeforeNestedClick = sent.length
let nestedPrevented = false
root.click({
  target: nestedControl,
  button: 0,
  defaultPrevented: false,
  preventDefault() { nestedPrevented = true },
})
assert.equal(sent.length, sentBeforeNestedClick, "outer hook ignores actions owned by a nested LiveView")
assert.equal(nestedPrevented, false, "nested action retains its owning LiveView's click event")
reply({id: sent[0].payload.id, accepted: false})
assert.deepEqual(resolutions[0], [target, sent[0].payload.id, false])
root.click({
  target: control,
  button: 0,
  defaultPrevented: false,
  preventDefault() {},
})
reply({id: sent[1].payload.id, accepted: true})
assert.equal(resolutions.length, 1, "accepted reply keeps preview until matching rendered state")
root.handoff(sent[1].payload.id)
assert.equal(resolutions.length, 1, "matching rendered state completes the accepted request")
control.attrs.set("lush-click", "stop")
control.attrs.delete("lush-velocity")
root.click({
  target: control,
  button: 0,
  defaultPrevented: false,
  preventDefault() {},
})
assert.equal(sent[2].payload.action, "stop")
assert.equal(sent[2].payload.target, "orb")
assert.equal("velocity" in sent[2].payload, false, "stop payload omits velocity")
assert.deepEqual(previews[2].slice(1), [sent[2].payload.id, [0, 0], sent[2].payload.position_timestamp_ms],
  "stop previews zero velocity at the reported logical position timestamp")
reply({id: sent[2].payload.id, accepted: true})
root.handoff(sent[2].payload.id)
assert.equal(resolutions.length, 1, "accepted stop hands off through matching target state")
control.attrs.set("lush-click", "linear")
control.attrs.set("lush-velocity", "120 -30")
root.click({
  target: control,
  button: 0,
  defaultPrevented: false,
  preventDefault() {},
})
lifecycle.destroyed.call(hook)
assert.equal(resolutions.length, 2, "hook teardown clears any outstanding preview")
assert.equal(root.listeners.size, 0)

{
  let frameCallback
  let frameId = 0
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return ++frameId }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }
  const actionCourseTarget = element("orb", {
    cx: "0",
    cy: "0",
    "lush-extrapolate": "cx cy",
    "data-lush-timestamp": "5000",
    "data-lush-action-course": JSON.stringify({
      id: "mount-course",
      started_at: 5000,
      origin: [0, 0],
      actions: [{to: [100, 0], duration_ms: 1000}],
      repeat: false,
    }),
  })
  actionCourseTarget.isConnected = true
  const actionCourseRoot = rootWith(control, actionCourseTarget)
  const actionCourseEvents = []
  const actionCourseHook = {
    el: actionCourseRoot,
    pushEvent(name, payload, callback) {
      actionCourseEvents.push({name, payload})
      callback?.({server_time_ms: 5000})
    },
  }
  const actionCourseLifecycle = createLushActionsHook({
    previewLinearAction() { return false },
    resolveLinearActionPreview() {},
  })
  const clock = mock.method(performance, "now", () => 1000)
  actionCourseLifecycle.mounted.call(actionCourseHook)
  assert.equal(actionCourseEvents[0]?.name, "lush:clock_ping", "course-only mounts synchronize the server clock")
  assert.ok(frameCallback, "initial mount registers the course before any LiveView update")
  const mountedAt = performance.now()
  frameCallback(mountedAt)
  assert.ok(Number(actionCourseTarget.getAttribute("cx")) < 0.1, "course begins at its declared origin on initial mount")

  actionCourseTarget.setAttribute("cx", "5")
  actionCourseTarget.setAttribute("cy", "5")
  actionCourseLifecycle.updated.call(actionCourseHook)
  const nextFrame = frameCallback
  assert.ok(nextFrame, "same-ID updates reschedule a declared course")
  nextFrame(mountedAt + 500)
  assert.ok(Math.abs(Number(actionCourseTarget.getAttribute("cx")) - 50) < 0.1,
    "course retains coordinate ownership through ordinary patches")
  actionCourseLifecycle.destroyed.call(actionCourseHook)
  clock.mock.restore()
}

{
  // LiveView locks the source of a push until its reply arrives.
  const scene = rootWith(element("control"), element("ball"))
  const controller = element("controller")
  controller.remove = mock.fn()
  scene.insertAdjacentElement = (where, node) => {
    assert.equal(where, "afterend")
    node.parentElement = scene.parentElement
  }
  const pushes = []
  const view = {
    pushHookEvent(source, _target, event) {
      return new Promise(resolve => pushes.push({source, event, resolve}))
    },
  }
  const originalPush = () => assert.fail("the scene would be locked")
  const instance = {el: scene, __view: () => view, pushEvent: originalPush}
  const previousDocument = globalThis.document
  globalThis.document = {createElement: () => controller}
  try {
    lifecycle.mounted.call(instance)
    const start = instance.pushEvent("lush:action", {action: "linear"})
    const stop = instance.pushEvent("lush:action", {action: "stop"})
    assert.equal(pushes.length, 2, "stop is sent while start awaits a reply")
    assert.equal(controller.parentElement, scene.owner)
    for (const push of pushes) {
      assert.equal(push.source, controller)
      assert.equal(scene.contains(push.source), false)
      push.resolve({reply: {accepted: true}})
    }
    await Promise.all([start, stop])
  } finally {
    lifecycle.destroyed.call(instance)
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
  assert.equal(controller.remove.mock.callCount(), 1)
  assert.equal(instance.pushEvent, originalPush)
}

console.log("Lush action delegation, payload, rejection, and cleanup checks passed")
