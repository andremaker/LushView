import {fixtureSerial, stampComposition} from "./support/actor_protocol.js"
import assert from "node:assert/strict"
import {mock} from "node:test"
import {createLushActorHook} from "./support/actor_protocol.js"

function element(id, attributes = {}, parentElement = null) {
  return {
    id,
    parentElement,
    attrs: new Map(Object.entries({...attributes,
      ...(attributes["data-lush-actor"] ? {"data-lush-serial": fixtureSerial} : {}),
      ...(attributes["data-lush-compositions"] ? {"data-lush-compositions": stampComposition(attributes["data-lush-compositions"])} : {}),
    })),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null },
    setAttribute(name, value) { this.attrs.set(name, name === "data-lush-compositions" ? stampComposition(value) : String(value)) },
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
      if (selector === "[lush-click]") return [control, target].filter(node => node.getAttribute("lush-click") !== null)
      if (selector === "[lush-mousemove]") return [control, target].filter(node => node.getAttribute("lush-mousemove") !== null)
      return [target]
    },
    querySelector() { return null },
    click(event) { listeners.get("click")(event) },
    key(name, event) { listeners.get(name)?.(event) },
    mouse(name, event) { listeners.get(name)?.(event) },
    pointer(name, event) { listeners.get(name)?.(event) },
    listeners,
    owner,
  })
  return root
}

function captureTimeouts() {
  const scheduled = []
  const setTimeoutMock = mock.method(globalThis, "setTimeout", (callback, delay = 0) => {
    const timer = {callback, delay, canceled: false}
    scheduled.push(timer)
    return timer
  })
  const clearTimeoutMock = mock.method(globalThis, "clearTimeout", timer => {
    if (timer) timer.canceled = true
  })

  return {
    scheduled,
    runNext(delay) {
      const timer = scheduled.find(timer => !timer.canceled && timer.delay === delay)
      assert.ok(timer, `expected a scheduled ${delay} ms actor tick`)
      timer.canceled = true
      timer.callback()
    },
    restore() {
      setTimeoutMock.mock.restore()
      clearTimeoutMock.mock.restore()
    },
  }
}

{
  const originalWindow = globalThis.window
  const windowRef = {}
  globalThis.window = windowRef
  const root = rootWith(element("control"), element("target"))
  const handlers = new Map()
  const scheduled = []
  let now = 1000
  const clock = mock.method(performance, "now", () => now)
  const timers = mock.method(globalThis, "setTimeout", (callback, delay) => {
    scheduled.push({callback, delay})
    return scheduled.length
  })
  const clearTimers = mock.method(globalThis, "clearTimeout", () => {})
  const hook = {
    el: root,
    handleEvent(name, callback) { handlers.set(name, callback); return name },
    removeHandleEvent(name) { handlers.delete(name) },
    pushEvent(name, _payload, callback) {
      if (name === "lush:clock_ping") callback?.({server_time_ms: now})
    },
  }
  const lifecycle = createLushActorHook({actorSnapThreshold: 1})
  try {
    lifecycle.mounted.call(hook)
    const receive = handlers.get("lush:actor_snapshot")
    const course = {id: "move", origin: {x: 10, y: 20}, started_at: 1000, repeat: false,
      steps: [{completion: "all", actions: [{attribute: "x", factors: {add: 20, milliseconds: 1000}}]}]}
    const snapshot = {actor: "pilot", sampled_at_ms: 1000, values: {x: 10, y: 20},
      change_rates: {x: 20, y: 0}, vectors: {position: ["x", "y"]},
      reconciliation: "client_responsive", course}
    receive(snapshot)
    scheduled.find(timer => timer.delay === 500).callback()
    now = 1500
    receive({...snapshot, sampled_at_ms: 1200, values: {x: 14, y: 20}})
    const actor = windowRef.LushView.actors.get("pilot", {within: root})
    assert.equal(actor.server.sameCourse, true, "unchanged courses still publish the latest comparison")
    assert.deepEqual(actor.server.historicalValues, {x: 14, y: 20},
      "public updates expose the logical position at the server sample time")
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
  const lifecycle = createLushActorHook({
    onActorState(actor, state, meta) { actorStates.push({actor, state, meta}) },
    actorSnapThreshold: 1,
    actorReportIntervalMs: 100,
  })

  try {
    lifecycle.mounted.call(hook)
    const receiveSnapshot = eventHandlers.get("lush:actor_snapshot")
    assert.equal(typeof receiveSnapshot, "function", "actor hook receives actor snapshots")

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
    assert.equal(hook._lushActor.reportActorSample("pilot"), true,
      "input hooks can explicitly report a local actor state")
    assert.equal(pushed.at(-1).name, "lush:actor_sample")
    assert.equal(pushed.at(-1).payload.actor, "pilot")
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20})
    assert.equal(Number.isFinite(pushed.at(-1).payload.position_age_ms), true,
      "reports use transit-age fallback until clock synchronization completes")
    assert.equal(hook._lushActor.reportActorSample("pilot"), false,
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
    assert.equal(hook._lushActor.reportActorSample("pilot"), true)
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20},
      "periodic reports carry the pre-snap logical target during recovery")

    now = 1850
    assert.equal(hook._lushActor.reportLogicalInput("pilot", "move", {
      kind: "attribute", name: "x", change_rate: 20,
    }), true)
    assert.deepEqual(pushed.at(-1).payload.values, {x: 10, y: 20},
      "control reports also carry the pre-snap target")
    assert.equal(pushed.at(-1).payload.change_rates.x, 20,
      "control reports reflect the latest input rate")
    assert.equal(hook._lushActor.actorAdapter.reportSample("pilot", 1890).values.x, 10.8,
      "the pre-snap target advances with the changed input until expiry")

    now = 1950
    assert.equal(hook._lushActor.reportActorSample("pilot"), true)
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
    assert.equal(hook._lushActor.reportActorSample("pilot"), true)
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
  const lifecycle = createLushActorHook({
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
  const lifecycle = createLushActorHook({})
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
      name: "lush:control_trigger", payload: {control: "cycle", input_index: 1, serial: fixtureSerial},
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
      {control: "cycle", input_index: 1, serial: fixtureSerial},
      {control: "cycle", input_index: 2, serial: fixtureSerial},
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
  const lifecycle = createLushActorHook({})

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
      serial: fixtureSerial,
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
  const timers = captureTimeouts()
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActorHook({})

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, actor_tick_interval_ms: 50, values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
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
    assert.equal(pushed.some(event => event.name === "lush:control_pointer"), false,
      "mouse target movement is buffered until the actor tick")
    const predicted = windowRef.LushView.actors.get("pilot", {within: root}).state
    assert.equal(predicted.courseId, "aim-run-1",
      "target input starts its matching target course locally")
    assert.deepEqual(predicted.changeRates, {x: 60, y: 80},
      "a 3:4 pointer direction uses normalized 0.6/0.8 base-rate multipliers")
    root.pointer("pointermove", {
      target: scene, pointerId: 1, clientX: 40, clientY: 76,
      composedPath() { return [scene, root] },
    })
    hook._lushActor.syncClock()
    const latestPrediction = windowRef.LushView.actors.get("pilot", {within: root}).state
    assert.equal(latestPrediction.courseId, "aim-run-2",
      "a newer pointer event updates the local course before server delivery")
    now = 1_100
    assert.deepEqual(windowRef.LushView.actors.get("pilot", {within: root}).state.values, {x: 15, y: 28})
    timers.runNext(50)
    assert.deepEqual(pushed.find(event => event.name === "lush:control_pointer"), {
      name: "lush:control_pointer", payload: {control: "aim", input_index: 2, point: [15, 28], serial: fixtureSerial},
    }, "the tick sends only the latest target using the configured actor interval")

    assert.equal(windowRef.LushView.controls.pointer("aim", {point: [120, 60]}, {within: root}), true,
      "the scoped JavaScript pointer method uses the same target path")
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 1,
      "programmatic pointer input is buffered too")
    timers.runNext(50)
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload, {
      control: "aim", input_index: 3, point: [120, 60], serial: fixtureSerial,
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
    timers.runNext(50)
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload.input_index, 6,
      "a server-published accepted input index seeds future browser sequence numbers")

    windowRef.LushView.controls.pointer("aim", {point: [140, 80]}, {within: root})
    const pendingFlush = timers.scheduled.find(timer => !timer.canceled && timer.delay === 50)
    assert.ok(pendingFlush, "a new pointer report is waiting for the next actor tick")
    lifecycle.destroyed.call(hook)
    assert.equal(pendingFlush.canceled, true, "teardown cancels the pending pointer flush")
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 3,
      "teardown does not send a late pointer event")
  } finally {
    lifecycle.destroyed.call(hook)
    timers.restore()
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
  const timers = captureTimeouts()
  const hook = {
    el: root,
    handleEvent(name, callback) { eventHandlers.set(name, callback); return name },
    removeHandleEvent(name) { eventHandlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActorHook({})

  try {
    lifecycle.mounted.call(hook)
    eventHandlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1_000, actor_tick_interval_ms: 100, values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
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
    move(85, 90)
    assert.equal(pushed.some(event => event.name === "lush:control_pointer"), false,
      "displacement events are buffered while local state updates immediately")
    assert.deepEqual(window.LushView.actors.get("pilot", {within: root}).state.values, {x: 35, y: 50},
      "each pointer delta is applied locally before the actor tick")
    timers.runNext(100)
    assert.deepEqual(pushed.find(event => event.name === "lush:control_pointer"), {
      name: "lush:control_pointer", payload: {control: "drag", input_index: 2, delta: [25, 30], serial: fixtureSerial},
    }, "the tick sends one accumulated displacement preserving the full movement")

    root.pointer("pointerleave", {target: scene, pointerId: 1, composedPath() { return [scene, root] }})
    move(100, 100)
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 1,
      "pointer leave resets the baseline without applying an unintended jump")
    move(110, 110)
    root.pointer("pointercancel", {target: scene, pointerId: 1, composedPath() { return [scene, root] }})
    move(120, 120)
    assert.equal(pushed.filter(event => event.name === "lush:control_pointer").length, 1,
      "pointer cancellation also resets the displacement baseline")
    timers.runNext(100)
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload.delta, [10, 10])
  } finally {
    lifecycle.destroyed.call(hook)
    timers.restore()
    clock.mock.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
}

{
  const bound = element("bound-circle", {
    "data-lush-actor": "pilot",
    "data-lush-serial": fixtureSerial,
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
  const lifecycle = createLushActorHook({})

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

    bound.setAttribute("data-lush-compositions", JSON.stringify({
      position: [
        {actor: "pilot", attribute: "x"},
        " ",
        {actor: "pilot", attribute: "y"},
      ],
    }))
    bound.setAttribute("position", "10 3")
    lifecycle.updated.call(hook)
    assert.equal(bound.getAttribute("position"), "11 3",
      "the shared root hook refreshes composed descendant attributes after a LiveView patch")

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
    bound.setAttribute("data-lush-serial", "0:aaaaaaaaaaaaaaaaaaaaaaaa:2")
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
  const lifecycle = createLushActorHook({})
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



console.log("Lush actor hook, actor snapshots, and cleanup checks passed")

// The same interception point must precede local changes and outgoing input.
{
  const originalWindow = globalThis.window
  const windowRef = {}
  globalThis.window = windowRef
  const scene = element("scene", {"lush-mousemove": "aim"})
  const button = element("button", {"lush-click": "cycle"})
  const root = rootWith(button, scene)
  root.setAttribute("data-lush-control", "move")
  const handlers = new Map()
  const pushed = []
  const seen = []
  const timers = captureTimeouts()
  const clock = mock.method(performance, "now", () => 1000)
  let reject = false
  const hook = {
    el: root,
    handleEvent(name, callback) { handlers.set(name, callback); return name },
    removeHandleEvent(name) { handlers.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) },
  }
  const lifecycle = createLushActorHook({
    beforeLogicalInput(context) {
      seen.push(context)
      if (reject) return false
      if (context.source === "logicalInput") return {...context.logicalInput, fractions: {x: 0, y: 1}}
      if (context.source === "pointer") return {point: [10, 80]}
      return context.logicalInput
    },
  })
  try {
    lifecycle.mounted.call(hook)
    handlers.get("lush:actor_snapshot")({
      actor: "pilot", sampled_at_ms: 1000, actor_tick_interval_ms: 50,
      values: {x: 10, y: 20}, change_rates: {x: 0, y: 0},
      change_rate_bases: {x: 100, y: 100}, boundaries: {x: [0, 200], y: [0, 100]},
      vectors: {position: ["x", "y"]}, reconciliation: "server_authoritative",
      controls: {
        move: {type: "keyboard", enabled: true, inputs: [{actor: "pilot", kind: "vector", name: "position"}]},
        aim: {type: "mousemove", mode: "target", enabled: true, inputs: [{actor: "pilot", kind: "vector", name: "position"}], input_index: 0, course_id_prefix: "aim"},
        cycle: {type: "trigger", enabled: true, inputs: [], input_index: 0, course_id_prefix: "cycle", courses: [
          {actor: "pilot", definition: {repeat: false, steps: [{actions: [{attribute: "x", factors: {add: 20, milliseconds: 1000}, options: {}}], completion: "all"}]}}
        ]},
      },
    })
    root.key("keydown", {key: "ArrowRight", target: root})
    assert.deepEqual(pushed.filter(event => event.name === "lush:actor_sample").at(-1).payload.input.fractions, {x: 0, y: 1})
    assert.deepEqual(windowRef.LushView.actors.get("pilot", {within: root}).state.changeRates, {x: 0, y: 100})
    assert.equal(windowRef.LushView.controls.pointer("aim", {point: [80, 20]}, {within: root}), true)
    const local = windowRef.LushView.actors.get("pilot", {within: root}).state
    assert.deepEqual(local.changeRates, {x: 0, y: 100})
    timers.runNext(50)
    assert.deepEqual(pushed.filter(event => event.name === "lush:control_pointer").at(-1).payload.point, [10, 80])
    assert.equal(windowRef.LushView.controls.trigger("cycle", {within: root}), true)
    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.courseId, "cycle-1")
    assert.equal(pushed.filter(event => event.name === "lush:control_trigger").length, 1)
    assert.deepEqual(seen.map(item => item.source), ["logicalInput", "pointer", "trigger"])
    assert.ok(seen.every(item => item.root === root))

    reject = true
    const sent = pushed.length
    const course = windowRef.LushView.actors.get("pilot", {within: root}).state.courseId
    root.key("keyup", {key: "ArrowRight", target: root})
    assert.equal(windowRef.LushView.controls.pointer("aim", {point: [100, 50]}, {within: root}), false)
    assert.equal(windowRef.LushView.controls.trigger("cycle", {within: root}), false)
    assert.equal(pushed.length, sent, "rejected inputs do not reach the server")
    assert.equal(windowRef.LushView.actors.get("pilot", {within: root}).state.courseId, course,
      "rejected inputs do not change the browser actor")
  } finally {
    lifecycle.destroyed.call(hook)
    clock.mock.restore()
    timers.restore()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
}

{
  const root = rootWith(element("control"), element("target"))
  root.setAttribute("data-lush-control", "steering drive")
  const target = root.querySelectorAll("[data-lush-actor]")[0]
  target.setAttribute("data-lush-actor", "car")
  target.setAttribute("data-lush-serial", fixtureSerial)
  target.setAttribute("data-lush-bindings", JSON.stringify({x: "x", y: "y"}))
  target.setAttribute("x", "0")
  target.setAttribute("y", "0")
  const events = new Map(), pushed = [], actorStates = [], timers = captureTimeouts()
  const hook = {el: root, handleEvent(name, callback) { events.set(name, callback); return name },
    removeHandleEvent(name) { events.delete(name) },
    pushEvent(name, payload, callback) { pushed.push({name, payload}); callback?.({accepted: true}) }}
  let now = 1_000
  let frameCallback = null
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame
  const originalCancelAnimationFrame = globalThis.cancelAnimationFrame
  const clock = mock.method(performance, "now", () => now)
  globalThis.requestAnimationFrame = callback => { frameCallback = callback; return 1 }
  globalThis.cancelAnimationFrame = () => { frameCallback = null }
  const calls = []
  const lifecycle = createLushActorHook({onActorState(_actor, state) { actorStates.push(state) },
    beforeLogicalInput({control, logicalInput, phase}) {
      calls.push({control, phase})
      if (phase === "frame" && logicalInput.kind === "vector") return {...logicalInput, fractions: {x: 1, y: 0}}
      return logicalInput
    }})
  try {
    lifecycle.mounted.call(hook)
    events.get("lush:actor_snapshot")({actor: "car", sampled_at_ms: now,
      values: {x: 0, y: 0, angle: 0}, change_rates: {x: 0, y: 0, angle: 0},
      change_rate_bases: {x: 100, y: 100, angle: 90}, boundaries: {}, vectors: {direction: ["x", "y"]},
      controls: {
        steering: {type: "keyboard", enabled: true, button_set: [{key: "a", amount: -1}], inputs: [{actor: "car", kind: "attribute", name: "angle"}]},
        drive: {type: "keyboard", enabled: true, button_set: [{key: "w", dimension: "y", amount: -1}], inputs: [{actor: "car", kind: "vector", name: "direction"}]},
      }, reconciliation: "client_responsive"})
    root.key("keydown", {key: "w", target: root})
    assert.deepEqual(calls, [{control: "steering", phase: "change"}, {control: "drive", phase: "change"}])
    calls.length = 0
    const reportsBeforeFrame = pushed.length
    now += 16
    const heldFrame = frameCallback
    frameCallback = null
    assert.equal(typeof heldFrame, "function", "a moving actor schedules its next animation frame")
    heldFrame(now)
    assert.deepEqual(calls, [{control: "drive", phase: "frame"}], "the RAF synchronously refreshes active held commands")
    assert.equal(pushed.length, reportsBeforeFrame,
      "a changed intercepted input waits for the next scheduled client update")
    assert.deepEqual(actorStates.at(-1).changeRates, {x: 100, y: 0, angle: 0},
      "the frame callback reapplies its transformed command to local actor state")
    const reportsBeforeUnchangedFrame = pushed.length
    const unchangedFrame = frameCallback
    frameCallback = null
    unchangedFrame(now + 16)
    assert.equal(pushed.length, reportsBeforeUnchangedFrame,
      "repeated unchanged values do not send immediate events")
    now += 100
    timers.runNext(100)
    const frameReports = pushed.slice(reportsBeforeFrame).filter(event => event.name === "lush:actor_sample")
    assert.equal(frameReports.length, 1,
      "the next scheduled client update reports a held input whose intercepted logical value changed")
    assert.deepEqual(frameReports[0].payload.input.fractions, {x: 1, y: 0},
      "the report contains the intercepted logical value")
    const reportsAfterChange = pushed.length
    const postReportFrame = frameCallback
    frameCallback = null
    postReportFrame(now + 16)
    assert.equal(pushed.length, reportsAfterChange,
      "unchanged intercepted values are not reported again on every frame")
    root.key("keyup", {key: "w", target: root})
    calls.length = 0
    const releaseFrame = frameCallback
    frameCallback = null
    releaseFrame?.(now + 16)
    assert.deepEqual(calls, [], "release clears the held command so subsequent frames do not refresh it")

    hook._lushActor.reportLogicalInput("car", "drive", {
      kind: "vector", name: "direction", fractions: {x: 0, y: -1},
    })
    calls.length = 0
    now += 16
    const persistentFrame = frameCallback
    frameCallback = null
    persistentFrame(now)
    assert.deepEqual(calls, [{control: "drive", phase: "frame"}],
      "a nonzero vector command persists and is refreshed without a held key")
  } finally {
    lifecycle.destroyed.call(hook)
    timers.restore()
    clock.mock.restore()
    if (originalRequestAnimationFrame === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = originalRequestAnimationFrame
    if (originalCancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = originalCancelAnimationFrame
  }
}
