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
    key(name, event) { listeners.get(name)?.(event) },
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

{
  const root = rootWith(element("control"), element("target"))
  const eventHandlers = new Map()
  const pushed = []
  const actorStates = []
  let now = 1000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) {
      eventHandlers.set(name, callback)
      return name
    },
    removeHandleEvent(name) {
      eventHandlers.delete(name)
    },
    pushEvent(name, payload, callback) {
      pushed.push({name, payload})
      callback?.({server_time_ms: now})
    },
  }
  const lifecycle = createLushActionsHook({
    onActorState(actor, state, meta) { actorStates.push({actor, state, meta}) },
    actorSnapThreshold: 1,
    actorReportIntervalMs: 100,
  })

  try {
    lifecycle.mounted.call(hook)
    const receiveSnapshot = eventHandlers.get("lush:actor_snapshot")
    assert.equal(typeof receiveSnapshot, "function", "existing LushActions hook receives actor snapshots")

    receiveSnapshot({
      actor: "pilot",
      sampled_at_ms: 1000,
      values: {x: 10, y: 20},
      change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {position: ["x", "y"]},
      reconciliation: "client_responsive",
    })

    assert.equal(actorStates.length, 1)
    assert.deepEqual(actorStates[0].state.values, {x: 10, y: 20})
    assert.equal(pushed.some(event => event.name === "lush:actor_sample"), false,
      "receiving a server snapshot does not start a report feedback loop")
    assert.equal(hook._lushActions.reportActorSample("pilot"), true,
      "input hooks can explicitly report a local actor state")
    assert.equal(pushed.at(-1).name, "lush:actor_sample")
    assert.equal(pushed.at(-1).payload.actor, "pilot")
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20})
    assert.equal(Number.isFinite(pushed.at(-1).payload.position_age_ms), true,
      "reports use transit-age fallback until clock synchronization completes")
    assert.equal(hook._lushActions.reportActorSample("pilot"), false,
      "reports are throttled by the configured minimum interval")

    now = 1200
    receiveSnapshot({
      actor: "pilot",
      sampled_at_ms: 1200,
      values: {x: 12, y: 20},
      change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {position: ["x", "y"]},
      reconciliation: "client_responsive",
    })
    assert.equal(actorStates.length, 2)
    assert.deepEqual(actorStates[1].state.values, {x: 12, y: 20},
      "the next server sample snaps only after exceeding the vector threshold")
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, 1,
      "a later server snapshot still does not report automatically")

    receiveSnapshot({
      actor: "pilot",
      sampled_at_ms: 1100,
      values: {x: 99, y: 99},
      change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {position: ["x", "y"]},
      reconciliation: "client_responsive",
    })
    assert.equal(actorStates.length, 2, "stale actor snapshots are ignored")
    assert.equal(hook._lushActions.reportActorSample("pilot"), true)
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, 2)
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
  }

  assert.equal(eventHandlers.has("lush:actor_snapshot"), false,
    "hook teardown removes the actor snapshot listener")
}

{
  const root = rootWith(element("control"), element("target"))
  root.setAttribute("data-lush-control", "direction_keys")
  const eventHandlers = new Map()
  const pushed = []
  const actorStates = []
  let now = 1000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActionsHook({
    onActorState(actor, state) { actorStates.push({actor, state}) },
  })
  const snapshot = (sampledAt, enabled, resumeHeld, rates = {x: 0, y: 0}) => eventHandlers.get("lush:actor_snapshot")({
    actor: "pilot", sampled_at_ms: sampledAt, values: {x: 0, y: 0}, change_rates: rates,
    change_rate_bases: {x: 100, y: 100}, boundaries: {x: [-100, 100], y: [-100, 100]},
    vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
    controls: {direction_keys: {
      type: "keyboard", enabled, resume_held_keys: resumeHeld,
      inputs: [{actor: "pilot", kind: "vector", name: "position"}],
    }},
  })

  try {
    lifecycle.mounted.call(hook)
    snapshot(1000, true, true)
    root.key("keydown", {key: "ArrowRight", target: root})
    assert.deepEqual(pushed.at(-1).payload.input, {kind: "vector", name: "position", fractions: {x: 1, y: 0}})
    assert.deepEqual(actorStates.at(-1).state.changeRates, {x: 100, y: 0},
      "the generic renderer callback receives immediate local prediction")
    root.key("keydown", {key: "ArrowUp", target: root})
    assert.ok(Math.abs(actorStates.at(-1).state.changeRates.x - 100 / Math.sqrt(2)) < 1e-9)
    assert.ok(Math.abs(actorStates.at(-1).state.changeRates.y + 100 / Math.sqrt(2)) < 1e-9)
    assert.equal(pushed.at(-1).payload.control, "direction_keys")
    assert.equal(pushed.at(-1).name, "lush:actor_sample")

    const reportsBeforeDisable = pushed.filter(event => event.name === "lush:actor_sample").length
    snapshot(1100, false, true, {x: 100 / Math.sqrt(2), y: -100 / Math.sqrt(2)})
    root.key("keydown", {key: "ArrowDown", target: root})
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, reportsBeforeDisable,
      "disabled controls track keys without transmitting new inputs")
    root.key("keyup", {key: "ArrowRight", target: root})
    root.key("keyup", {key: "ArrowUp", target: root})
    snapshot(1200, true, true, {x: 100 / Math.sqrt(2), y: -100 / Math.sqrt(2)})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: 1},
      "the default policy resumes keys still held when the control becomes enabled")

    snapshot(1300, false, false, {x: 0, y: 100})
    root.key("keyup", {key: "ArrowDown", target: root})
    root.key("keydown", {key: "ArrowUp", target: root})
    snapshot(1400, true, false, {x: 0, y: 100})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: 0},
      "wait-for-release mode clears retained input and blocks keys held during re-enable")
    const reportsBeforeBlockedRepeat = pushed.filter(event => event.name === "lush:actor_sample").length
    root.key("keydown", {key: "ArrowUp", target: root})
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, reportsBeforeBlockedRepeat,
      "a key held across re-enable must be released before it can contribute")
    root.key("keyup", {key: "ArrowUp", target: root})
    root.key("keydown", {key: "ArrowUp", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: -1})
    assert.equal(actorStates.length, 11,
      "every accepted local input has one state writer; snapshots do not create report feedback")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
  }
  assert.equal(root.listeners.has("keydown"), false)
  assert.equal(root.listeners.has("keyup"), false)
}

{
  const bound = element("bound-circle", {
    "data-lush-actor": "pilot",
    "data-lush-bindings": JSON.stringify({x: "cx", y: "cy"}),
    cx: "0",
    cy: "0",
  })
  bound.isConnected = true
  const root = rootWith(element("control"), bound)
  const handlers = new Map()
  let now = 1_000
  let frameCallback = null
  let nextFrameId = 0
  const canceledFrames = []
  const originalWindow = globalThis.window
  const clock = mock.method(performance, "now", () => now)
  globalThis.requestAnimationFrame = callback => {
    frameCallback = callback
    return ++nextFrameId
  }
  globalThis.cancelAnimationFrame = id => {
    canceledFrames.push(id)
    frameCallback = null
  }
  const hook = {
    el: root,
    handleEvent(name, callback) { handlers.set(name, callback); return name },
    removeHandleEvent(name) { handlers.delete(name) },
    pushEvent(_name, _payload, callback) { callback?.({server_time_ms: now}) },
  }
  const lifecycle = createLushActionsHook({previewLinearAction() {}, resolveLinearActionPreview() {}})

  try {
    lifecycle.mounted.call(hook)
    const receive = handlers.get("lush:actor_snapshot")
    receive({
      actor: "pilot",
      sampled_at_ms: now,
      values: {x: 10, y: 3},
      change_rates: {x: 2, y: 0},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {},
      reconciliation: "server_authoritative",
    })
    assert.equal(bound.getAttribute("cx"), "10", "accepted initial values render immediately")

    now = 1_500
    const firstFrame = frameCallback
    frameCallback = null
    firstFrame(now)
    assert.equal(bound.getAttribute("cx"), "11", "the actor runtime advances mapped values per frame")

    // Simulate LiveView patching stale server values onto the same actor mapping.
    bound.setAttribute("cx", "10")
    lifecycle.updated.call(hook)
    assert.equal(bound.getAttribute("cx"), "11",
      "the hook restores the current presentation synchronously after a patch")

    // A changed mapping uses the new mapped value and leaves the old destination alone.
    bound.setAttribute("data-lush-bindings", JSON.stringify({y: "cy"}))
    bound.setAttribute("cx", "99")
    bound.setAttribute("cy", "99")
    lifecycle.updated.call(hook)
    assert.equal(bound.getAttribute("cx"), "99", "removed mappings no longer own their old DOM attribute")
    assert.equal(bound.getAttribute("cy"), "3", "the new mapping receives the actor's current value")

    receive({
      actor: "other",
      sampled_at_ms: now,
      values: {x: 7},
      change_rates: {x: 2},
      boundaries: {x: [0, 100]},
      vectors: {},
      reconciliation: "server_authoritative",
    })
    bound.setAttribute("data-lush-actor", "other")
    bound.setAttribute("data-lush-bindings", JSON.stringify({x: "cy"}))
    bound.setAttribute("cy", "100")
    lifecycle.updated.call(hook)
    assert.equal(bound.getAttribute("cy"), "7",
      "changing actor identity renders the new actor instead of preserving the old actor's presentation")
    assert.ok(frameCallback, "active mapped rates keep animation frames scheduled")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }

  assert.equal(frameCallback, null, "hook teardown cancels the outstanding actor frame")
  assert.ok(canceledFrames.length > 0)
}

console.log("Lush action delegation, actor snapshots, and cleanup checks passed")
