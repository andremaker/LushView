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
    getBoundingClientRect() { return this.rect ?? {left: 0, top: 0, width: 200, height: 100} },
    closest(selector) {
      let current = this
      while (current) {
        if (/^\[.+\]$/.test(selector) && current.getAttribute(selector.slice(1, -1)) !== null) return current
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
      if (selector === "[lush-click]") return [control, target].filter(node => node.getAttribute("lush-click") !== null)
      if (selector === "[lush-mousemove]") return [control, target].filter(node => node.getAttribute("lush-mousemove") !== null)
      return [target]
    },
    querySelector() { return null },
    click(event) { listeners.get("click")(event) },
    key(name, event) { listeners.get(name)?.(event) },
    mouse(name, event) { listeners.get(name)?.(event) },
    pointer(name, event) { listeners.get(name)?.(event) },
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
assert.equal(root.listeners.size, 5, "click, pointer, and handoff listeners are registered")
lifecycle.mounted.call(hook)
assert.equal(root.listeners.size, 5, "remount replaces listeners instead of duplicating them")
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
  const clockCallbacks = []
  let now = 1000
  const clock = mock.method(performance, "now", () => now)
  const timers = mock.method(globalThis, "setTimeout", callback => {
    clockCallbacks.push(callback)
    return callback
  })
  const clearTimers = mock.method(globalThis, "clearTimeout", () => {})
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
      controls: {
        move: {
          type: "keyboard",
          enabled: true,
          resume_held_keys: true,
          inputs: [{actor: "pilot", kind: "attribute", name: "x"}],
        },
      },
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

    now = 1500
    clockCallbacks.shift()()

    now = 1700
    receiveSnapshot({
      actor: "pilot",
      sampled_at_ms: 1500,
      values: {x: 12, y: 20},
      change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {position: ["x", "y"]},
      controls: {
        move: {
          type: "keyboard",
          enabled: true,
          resume_held_keys: true,
          inputs: [{actor: "pilot", kind: "attribute", name: "x"}],
        },
      },
      reconciliation: "client_responsive",
    })
    assert.equal(actorStates.length, 3)
    assert.deepEqual(actorStates[2].state.values, {x: 12, y: 20},
      "the next server sample snaps only after exceeding the vector threshold")
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, 1,
      "a later server snapshot still does not report automatically")

    now = 1800
    assert.equal(hook._lushActions.reportActorSample("pilot"), true)
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20},
      "periodic reports carry the pre-snap logical target during recovery")

    now = 1850
    assert.equal(hook._lushActions.reportControlInput("pilot", "move", {
      kind: "attribute", name: "x", change_rate: 20,
    }), true)
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20},
      "control reports also carry the pre-snap target")
    assert.equal(pushed.at(-1).payload.change_rates.x, 20,
      "control reports reflect the latest input rate")
    assert.equal(hook._lushActions.actorAdapter.reportSample("pilot", 1890).values.x, 10.8,
      "the pre-snap target advances with the changed input until expiry")

    now = 1950
    assert.equal(hook._lushActions.reportActorSample("pilot"), true)
    assert.deepEqual(pushed.at(-1).payload.values, {x: 14, y: 20},
      "periodic reports return to the snapped logical state after recovery expires")

    const statesBeforeStaleSnapshot = actorStates.length
    receiveSnapshot({
      actor: "pilot",
      sampled_at_ms: 1400,
      values: {x: 99, y: 99},
      change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100},
      boundaries: {x: [0, 100], y: [0, 100]},
      vectors: {position: ["x", "y"]},
      reconciliation: "client_responsive",
    })
    assert.equal(actorStates.length, statesBeforeStaleSnapshot, "stale actor snapshots are ignored")
    now = 2050
    assert.equal(hook._lushActions.reportActorSample("pilot"), true)
    assert.equal(pushed.filter(event => event.name === "lush:actor_sample").length, 5)
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    timers.mock.restore()
    clearTimers.mock.restore()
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
  const originalWindow = globalThis.window
  const windowRef = {}
  globalThis.window = windowRef
  const trigger = element("cycle", {"lush-click": "cycle"})
  const root = rootWith(trigger, element("target"))
  const eventHandlers = new Map()
  const pushed = []
  const clockCallbacks = []
  let now = 1_000
  const clock = mock.method(performance, "now", () => now)
  const timers = mock.method(globalThis, "setTimeout", callback => {
    clockCallbacks.push(callback)
    return callback
  })
  const clearTimers = mock.method(globalThis, "clearTimeout", () => {})
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) {
      pushed.push({name, payload})
      if (name === "lush:clock_ping") callback?.({server_time_ms: now})
      if (name === "lush:control_trigger") callback?.({accepted: true, control: payload.control, input_index: payload.input_index})
    },
  }
  const lifecycle = createLushActionsHook({})
  const course = (attribute, factors) => ({
    repeat: false,
    steps: [{actions: [{attribute, factors, options: {}}], completion: "all"}],
  })

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {cycle: {
        type: "trigger", enabled: true, resume_held_keys: true, inputs: [], input_index: 0,
        course_id_prefix: "cycle-run",
        courses: [
          {actor: "pilot", definition: course("x", {add: 20, milliseconds: 1_000})},
          {actor: "pilot", definition: course("x", {target: 0, milliseconds: 1_000})},
        ],
      }},
    })

    const click = {
      button: 0, target: trigger, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
      composedPath() { return [trigger, root] },
    }
    root.click(click)
    assert.equal(click.defaultPrevented, true)
    assert.deepEqual(pushed.find(event => event.name === "lush:control_trigger"), {
      name: "lush:control_trigger", payload: {control: "cycle", input_index: 1},
    }, "the click requests only the server-configured course")
    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.courseId, "cycle-run-1",
      "lush-click installs the configured course immediately in the browser actor")

    now = 1_500
    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.values.x, 20)

    clockCallbacks.shift()()
    now = 1_500
    assert.equal(windowRef.LushView.controls.trigger("cycle", {within: root}), true,
      "the scoped JavaScript trigger uses the same local and server path as lush-click")
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_trigger").map(event => event.payload), [
      {control: "cycle", input_index: 1},
      {control: "cycle", input_index: 2},
    ], "configured courses cycle in declaration order without client position or timing claims")

    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_100, values: {x: 11, y: 20}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {cycle: {
        type: "trigger", enabled: true, resume_held_keys: true, inputs: [], input_index: 1,
        course_id_prefix: "cycle-run",
        courses: [
          {actor: "pilot", definition: course("x", {add: 20, milliseconds: 1_000})},
          {actor: "pilot", definition: course("x", {target: 0, milliseconds: 1_000})},
        ],
      }},
      course: {
        id: "cycle-run-1", origin: {x: 10, y: 20}, started_at: 1_000, repeat: false,
        steps: [{actions: [{attribute: "x", factors: {add: 20, milliseconds: 1_000}, options: {}}], completion: "all"}],
      },
    })

    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.courseId, "cycle-run-2",
      "a delayed snapshot for the earlier trigger must not restart its course")
    now = 1_750
    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.values.x, 15)
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    timers.mock.restore()
    clearTimers.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
}

{
  const originalWindow = globalThis.window
  const windowRef = {}
  globalThis.window = windowRef
  const trigger = element("stop", {"lush-click": "motion"})
  const root = rootWith(trigger, element("scene"))
  const eventHandlers = new Map()
  const pushed = []
  let now = 1_000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) {
      pushed.push({name, payload})
      callback?.({accepted: true, control: payload.control, input_index: payload.input_index})
    },
  }
  const lifecycle = createLushActionsHook({})

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, values: {x: 0}, change_rates: {x: 10},
      change_rate_bases: {x: 10}, boundaries: {x: [0, 100]}, vectors: {position: ["x"]},
      reconciliation: {policy: "furthest_progress"},
      controls: {motion: {
        type: "trigger", enabled: true, inputs: [], input_index: 0,
        course_id_prefix: "motion-run",
        courses: [{actor: "pilot", definition: {repeat: false, steps: [
          {actions: [{attribute: "x", factors: {add: 0, milliseconds: 1}, options: {}}], completion: "all"},
        ]}}],
      }},
      course: {
        id: "cycle-run", started_at: 1_000, origin: {x: 0}, repeat: true,
        steps: [{actions: [{attribute: "x", factors: {rate: 10, milliseconds: 1_000}, options: {}}], completion: "all"}],
      },
    })

    now = 1_200
    root.click({
      button: 0, target: trigger, defaultPrevented: false,
      preventDefault() {}, stopPropagation() {}, composedPath() { return [trigger, root] },
    })

    assert.deepEqual(pushed.find(event => event.name === "lush:control_trigger").payload, {
      control: "motion",
      input_index: 1,
      preceding_course: {
        id: "cycle-run",
        progress: {cycle: 0, step_index: 0, remaining_ms: 800},
      },
    }, "furthest-progress trigger sends only a course id and progress request")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
}

{
  const originalWindow = globalThis.window
  const windowRef = {}
  globalThis.window = windowRef
  const scene = element("scene", {"lush-mousemove": "aim"})
  scene.rect = {left: 10, top: 20, width: 400, height: 200}
  scene.viewBox = {baseVal: {x: 0, y: 0, width: 200, height: 100}}
  const root = rootWith(element("control"), scene)
  root.rect = scene.rect
  root.viewBox = scene.viewBox
  const eventHandlers = new Map()
  const pushed = []
  let now = 1_000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActionsHook({})

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {aim: {
        type: "mousemove", mode: "target", enabled: true, inputs: [{actor: "pilot", kind: "vector", name: "position"}],
        input_index: 0, course_id_prefix: "aim-run",
      }},
    })

    root.pointer("pointermove", {
      target: scene, pointerId: 1, clientX: 36, clientY: 68,
      composedPath() { return [scene, root] },
    })
    assert.deepEqual(pushed.find(event => event.name === "lush:control_pointer"), {
      name: "lush:control_pointer", payload: {control: "aim", input_index: 1, point: [13, 24]},
    }, "mouse target mode sends coordinates transformed into the SVG viewBox frame")
    const predicted = windowRef.LushView.actors.get("pilot", {within: root}).state
    assert.equal(predicted.courseId, "aim-run-1",
      "target input starts its matching target course locally")
    assert.deepEqual(predicted.changeRates, {x: 60, y: 80},
      "a 3:4 pointer direction uses normalized 0.6/0.8 base-rate multipliers")
    now = 1_050
    assert.deepEqual(windowRef.LushView.actors.get("pilot", {within: root}).state.values, {x: 13, y: 24},
      "the normalized client course reaches the exact target at its derived completion time")

    assert.equal(windowRef.LushView.controls.pointer("aim", {point: [120, 60]}, {within: root}), true,
      "the scoped JavaScript pointer method uses the same target path")
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload, {
      control: "aim", input_index: 2, point: [120, 60],
    })
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: now, values: {x: 120, y: 60}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {aim: {
        type: "mousemove", mode: "target", enabled: true,
        inputs: [{actor: "pilot", kind: "vector", name: "position"}],
        input_index: 5, course_id_prefix: "aim-run",
      }},
    })
    windowRef.LushView.controls.pointer("aim", {point: [130, 70]}, {within: root})
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload.input_index, 6,
      "a server-published accepted input index seeds future browser sequence numbers")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
}

{
  const originalWindow = globalThis.window
  globalThis.window = {}
  const scene = element("scene", {"lush-mousemove": "drag"})
  scene.rect = {left: 10, top: 20, width: 200, height: 100}
  const root = rootWith(element("control"), scene)
  const eventHandlers = new Map()
  const pushed = []
  let now = 1_000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActionsHook({})

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {drag: {
        type: "mousemove", mode: "displacement", enabled: true,
        inputs: [{actor: "pilot", kind: "vector", name: "position"}], input_index: 0,
      }},
    })

    const move = (clientX, clientY) => root.pointer("pointermove", {
      target: scene, pointerId: 1, clientX, clientY, composedPath() { return [scene, root] },
    })
    move(60, 60)
    assert.equal(pushed.some(event => event.name === "lush:control_pointer"), false,
      "the first displacement event establishes a baseline")
    move(75, 80)
    assert.deepEqual(pushed.find(event => event.name === "lush:control_pointer"), {
      name: "lush:control_pointer", payload: {control: "drag", input_index: 1, delta: [15, 20]},
    })
    assert.deepEqual(window.LushView.actors.get("pilot", {within: root}).state.values, {x: 25, y: 40},
      "displacement updates the browser actor immediately")

    root.pointer("pointerleave", {target: scene, pointerId: 1, composedPath() { return [scene, root] }})
    move(100, 100)
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 1,
      "pointer leave resets the baseline without applying an unintended jump")
    move(110, 110)
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload.delta, [10, 10])
    root.pointer("pointercancel", {target: scene, pointerId: 1, composedPath() { return [scene, root] }})
    move(120, 120)
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 2,
      "pointer cancellation also resets the displacement baseline")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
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

{
  const root = rootWith(element("control"), element("target"))
  root.setAttribute("data-lush-control", "direction_keys")
  const eventHandlers = new Map()
  const pushed = []
  let now = 1_000
  const clock = mock.method(performance, "now", () => now)
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActionsHook({})
  const report = (sampledAt, buttonSet, inputs = [{actor: "pilot", kind: "vector", name: "position"}]) => eventHandlers.get("lush:actor_snapshot")({
    actor: "pilot", sampled_at_ms: sampledAt, values: {x: 0, y: 0, width: 5}, change_rates: {x: 0, y: 0, width: 0},
    change_rate_bases: {x: 100, y: 100, width: 20}, boundaries: {x: [-100, 100], y: [-100, 100], width: [0, 100]},
    vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
    controls: {direction_keys: {
      type: "keyboard", enabled: true, resume_held_keys: true,
      inputs,
      ...(buttonSet === undefined ? {} : {button_set: buttonSet}),
    }},
  })
  const controlEvents = () => pushed.filter(event => event.name === "lush:actor_sample")

  try {
    lifecycle.mounted.call(hook)
    report(1_000)
    root.key("keydown", {key: "w", target: root})
    assert.equal(controlEvents().length, 0, "the default keyboard scheme accepts arrow keys only")
    root.key("keydown", {key: "ArrowUp", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: -1},
      "an omitted button set uses the arrow-key defaults")
    root.key("keyup", {key: "ArrowUp", target: root})

    now += 100
    report(1_100, "wasd")
    root.key("keydown", {key: "w", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: -1},
      "the named WASD set maps W to the second vector dimension")
    root.key("keyup", {key: "w", target: root})

    now += 100
    report(1_200, [
      {key: "KeyI", dimension: "y", amount: -0.5},
      {key: "l", dimension: "x", amount: 0.25},
    ])
    root.key("keydown", {key: "i", code: "KeyI", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: -0.5},
      "custom code identities match KeyboardEvent.code when event.key differs")
    root.key("keyup", {key: "I", code: "KeyI", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: 0},
      "keyup with the same physical code releases a key even if its key value changed")
    root.key("keydown", {key: "l", code: "KeyL", target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0.25, y: 0})

    now += 100
    report(1_300, [{key: "i", amount: -0.5}], [{actor: "pilot", kind: "attribute", name: "width"}])
    root.key("keydown", {key: "i", code: "KeyI", target: root})
    assert.equal(pushed.at(-1).payload.input.change_rate, -10,
      "custom key/amount entries scale scalar base rate by the configured fraction")
    root.key("keyup", {key: "i", code: "KeyI", target: root})

    now += 100
    report(1_400, null, [{actor: "pilot", kind: "attribute", name: "width"}])
    const inputsBeforeNullButtonSet = controlEvents().length
    root.key("keydown", {key: "ArrowRight", code: "ArrowRight", target: root})
    assert.equal(controlEvents().length, inputsBeforeNullButtonSet,
      "an explicit null button_set suppresses default keyboard mapping for a generic scalar control")
    root.key("keyup", {key: "ArrowRight", code: "ArrowRight", target: root})

    now += 100
    report(1_500, [{key: {mouse_button: "left"}, dimension: "x", amount: 0.5}])
    root.mouse("mousedown", {button: 0, target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0.5, y: 0},
      "a tagged left mouse-button key contributes its configured vector fraction while held")
    root.mouse("mouseup", {button: 0, target: root})
    assert.deepEqual(pushed.at(-1).payload.input.fractions, {x: 0, y: 0},
      "releasing the mouse button clears only that configured contribution")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
  }
}



console.log("Lush action delegation, actor snapshots, and cleanup checks passed")
