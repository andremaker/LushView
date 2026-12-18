import assert from "node:assert/strict"
import {createActorAdapter} from "./support/actor_protocol.js"
import {createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"

const updates = []
const adapter = createActorAdapter({onState: (actor, state, meta) => updates.push({actor, state, meta})})
adapter.attachActor("pilot", {
  values: {x: 10, y: 0},
  changeRates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 1000,
  reconciliation: "client_responsive",
})

const first = adapter.receiveSnapshot({
  actor: "pilot",
  sampled_at_ms: 1000,
  values: {x: 10, y: 0},
  change_rates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1})
assert.equal(first.accepted, true)
assert.deepEqual(adapter.getState("pilot", 1000).values, {x: 10, y: 0})

const second = adapter.receiveSnapshot({
  actor: "pilot",
  sampled_at_ms: 1200,
  values: {x: 12, y: 0},
  change_rates: {x: 0, y: 0},
  boundaries: {x: [0, 100], y: [0, 100]},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1})
assert.equal(second.vectorActions.position.action, "snap")
assert.deepEqual(adapter.getState("pilot", 1200).values, {x: 12, y: 0})
assert.equal(updates.length, 2, "each accepted snapshot publishes named state to the adapter")

const autoAttached = adapter.receiveSnapshot({
  actor: "drone",
  sampled_at_ms: 1200,
  values: {altitude: 50},
  change_rates: {altitude: 0},
  boundaries: {altitude: [0, 100]},
  vectors: {position: ["altitude"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1200, serverMinusClientMs: 0, threshold: 1})
assert.equal(autoAttached.initial, true, "unseen actors initialize from the server sample")
assert.deepEqual(adapter.getState("drone", 1200).values, {altitude: 50})

const baseWindowAdapter = createActorAdapter()
baseWindowAdapter.attachActor("ship", {
  values: {x: 80, y: 0},
  changeRates: {x: 0, y: 0},
  changeRateBases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 1000,
  reconciliation: "client_responsive",
})
const baseWindowSample = baseWindowAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1000,
  values: {x: 0, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: {policy: "client_responsive", snap_window_ms: 500},
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(baseWindowSample.vectorActions.position.action, "preserve",
  "the legacy base-speed window remains available while both current rates are zero")

const elapsedServerAdapter = createActorAdapter()
elapsedServerAdapter.attachActor("ship", {
  values: {x: 148, y: 0},
  changeRates: {x: 0, y: 0},
  changeRateBases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 980,
  reconciliation: "client_responsive",
})
const elapsedServerSample = elapsedServerAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1000,
  values: {x: 0, y: 0},
  change_rates: {x: 180, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: {policy: "client_responsive", snap_window_ms: 500},
}, {clientNowMs: 1325, serverMinusClientMs: 20})
assert.equal(elapsedServerSample.vectorActions.position.action, "preserve",
  "the projected state is already inside the current threshold")
assert.equal(elapsedServerSample.vectorActions.position.divergence, 148,
  "divergence is measured at matching timestamps")
assert.equal(elapsedServerSample.state.values.x, 148,
  "historical divergence alone does not correct the current state")
assert.deepEqual(elapsedServerSample.state.changeRates, {x: 0, y: 0},
  "the snap preserves the client's logical rates")
assert.ok(Math.abs(elapsedServerSample.projectedServerValues.x - 62.1) < 1e-9,
  "the time-projected server values remain available independently of reconciliation")

const explicitAdapter = createActorAdapter()
explicitAdapter.attachActor("ship", {
  values: {x: 80, y: 0},
  changeRates: {x: 0, y: 0},
  changeRateBases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 980,
  reconciliation: "client_responsive",
})
const explicitOverride = explicitAdapter.receiveSnapshot({
  actor: "ship",
  sampled_at_ms: 1000,
  values: {x: 78, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0, threshold: 1})
assert.equal(explicitOverride.vectorActions.position.action, "snap",
  "an explicit snap distance overrides the time-derived threshold")

const perVectorAdapter = createActorAdapter()
perVectorAdapter.attachActor("rig", {
  values: {x: 80, opacity: 30},
  changeRates: {x: 0, opacity: 0},
  changeRateBases: {x: 180, opacity: 20},
  boundaries: {},
  vectors: {motion: ["x"], light: ["opacity"]},
  sampledAtMs: 980,
  reconciliation: "client_responsive",
})
const perVector = perVectorAdapter.receiveSnapshot({
  actor: "rig",
  sampled_at_ms: 1000,
  values: {x: 0, opacity: 0},
  change_rates: {x: 0, opacity: 0},
  change_rate_bases: {x: 180, opacity: 20},
  boundaries: {},
  vectors: {motion: ["x"], light: ["opacity"]},
  reconciliation: "client_responsive",
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(perVector.vectorActions.motion.action, "preserve",
  "the fast vector uses its own base-speed window despite zero current rates")
assert.equal(perVector.vectorActions.light.action, "snap",
  "the slower vector uses its own smaller base-speed window")

for (const offset of [null, 0]) {
  const updates = []
  const local = createActorAdapter({onState: (...args) => updates.push(args)})
  local.attachActor("camera", {
    values: {yaw: 10}, changeRates: {yaw: 5}, sampledAtMs: 1_000,
    vectors: {rotation: ["yaw"]}, reconciliation: "client_authoritative",
  })
  const result = local.receiveSnapshot({
    actor: "camera", sampled_at_ms: 1_100, values: {yaw: 90}, change_rates: {yaw: 0},
    reconciliation: "server_authoritative",
    course: {id: "server-course", started_at: 1_100, origin: {yaw: 90}, repeat: false,
      steps: [{completion: "all", actions: [{attribute: "yaw", factors: {target: 180, milliseconds: 1000}}]}]},
  }, {clientNowMs: 1_200, serverMinusClientMs: offset})
  assert.equal(result.accepted, false, "server snapshots cannot replace client authority")
  assert.equal(local.getState("camera", 1_400).values.yaw, 12)
  assert.equal(local.getState("camera", 1_400).courseActive, false)
  assert.equal(local.latestServerSample("camera"), null, "ignored state is not used for comparison")
  assert.equal(updates.length, 0, "ignored snapshots do not publish actor updates")
}

{
  const adapter = createActorAdapter()
  const initial = adapter.receiveSnapshot({
    actor: "camera", sampled_at_ms: 1_000, values: {yaw: 20}, change_rates: {yaw: 0},
    reconciliation: "client_authoritative",
  }, {clientNowMs: 1_000, serverMinusClientMs: 0})
  assert.equal(initial.accepted, true, "the first snapshot initializes the actor")
  assert.equal(adapter.getState("camera", 1_000).values.yaw, 20)
  const update = adapter.receiveSnapshot({
    actor: "camera", sampled_at_ms: 1_100, values: {yaw: 90}, change_rates: {yaw: 0},
    reconciliation: "client_authoritative",
  }, {clientNowMs: 1_100, serverMinusClientMs: 0})
  assert.equal(update.ignoredClientAuthoritativeSnapshot, true)
  assert.equal(adapter.getState("camera", 1_100).values.yaw, 20)
}

{
  const runtime = createActorRuntime({values: {yaw: 10}, changeRates: {yaw: 5}, sampledAtMs: 1_000,
    vectors: {rotation: ["yaw"]}})
  const result = runtime.receive({sampled_at_ms: 1_100, values: {yaw: 90}, change_rates: {yaw: 0}}, {
    clientNowMs: 1_200, serverMinusClientMs: 0, policy: "client_authoritative",
  })
  assert.equal(result.accepted, false)
  assert.equal(runtime.sample(1_400).values.yaw, 12)
  assert.equal(runtime.latestServerSample(), null)
}

const clientAuthorityAdapter = createActorAdapter()
clientAuthorityAdapter.attachActor("client", {
  values: {x: 80, y: 0},
  changeRates: {x: 0, y: 0},
  changeRateBases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  sampledAtMs: 1000,
  reconciliation: {policy: "client_authoritative", snap_window_ms: 500},
})
const clientAuthority = clientAuthorityAdapter.receiveSnapshot({
  actor: "client",
  sampled_at_ms: 1000,
  values: {x: 0, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: {policy: "client_authoritative", snap_window_ms: 500},
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(clientAuthority.ignoredClientAuthoritativeSnapshot, true)
const clientAuthorityOutsideThreshold = clientAuthorityAdapter.receiveSnapshot({
  actor: "client",
  sampled_at_ms: 1_100,
  values: {x: 200, y: 0},
  change_rates: {x: 0, y: 0},
  change_rate_bases: {x: 180, y: 180},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: {policy: "client_authoritative", snap_window_ms: 500},
}, {clientNowMs: 1_100, serverMinusClientMs: 0})
assert.equal(clientAuthorityOutsideThreshold.ignoredClientAuthoritativeSnapshot, true,
  "client-authoritative policy ignores server state regardless of divergence")
assert.equal(clientAuthorityAdapter.getState("client", 1_100).values.x, 80)
assert.equal(clientAuthorityAdapter.reportSample("client", 1_100).values.x, 80,
  "client-authoritative policy does not send a client-responsive snap recovery target")

const authoritativeCameraAdapter = createActorAdapter()
authoritativeCameraAdapter.attachActor("camera", {
  values: {yaw: 0, pitch: 0},
  changeRates: {yaw: 0, pitch: 0},
  changeRateBases: {yaw: 90, pitch: 90},
  boundaries: {},
  vectors: {},
  sampledAtMs: 1_000,
  reconciliation: "client_authoritative",
  controls: {
    camera_pitch: {
      type: "keyboard",
      inputs: [{actor: "camera", kind: "attribute", name: "pitch"}],
    },
  },
})
const delayedPresetCourse = {
  id: "camera-preset-1", started_at: 1_000, origin: {yaw: 0, pitch: 0}, repeat: false,
  steps: [{actions: [{attribute: "yaw", factors: {add: 90, milliseconds: 1_000}, options: {}}], completion: "all"}],
}
const localPitchInput = authoritativeCameraAdapter.applyControlInput("camera", "camera_pitch", {
  kind: "attribute", name: "pitch", change_rate: -90,
}, 1_100)
assert.equal(localPitchInput.accepted, true)
const delayedPresetSnapshot = authoritativeCameraAdapter.receiveSnapshot({
  actor: "camera", sampled_at_ms: 1_150, values: {yaw: 0, pitch: 0}, change_rates: {yaw: 0, pitch: 0},
  reconciliation: "client_authoritative", course: delayedPresetCourse,
}, {clientNowMs: 1_150, serverMinusClientMs: 0})
assert.equal(delayedPresetSnapshot.ignoredClientAuthoritativeSnapshot, true,
  "server courses cannot overtake client-authoritative input")
assert.deepEqual(authoritativeCameraAdapter.getState("camera", 1_200).values, {yaw: 0, pitch: -9})

// Without a clock offset, a server course cannot be ordered against local input.
const unsynchronizedCamera = createActorAdapter()
unsynchronizedCamera.attachActor("camera", {
  values: {yaw: 0, pitch: 0, radius: 16}, changeRates: {yaw: 0, pitch: 0, radius: 0},
  changeRateBases: {yaw: 90, pitch: 90}, vectors: {}, sampledAtMs: 1_000,
  reconciliation: "client_authoritative",
  controls: {
    look: {type: "keyboard", inputs: [{actor: "camera", kind: "attribute", name: "pitch"}]},
    zoom: {type: "custom", inputs: [{actor: "camera", kind: "attribute", name: "radius"}]},
  },
})
unsynchronizedCamera.applyControlInput("camera", "look", {
  kind: "attribute", name: "pitch", change_rate: -90,
}, 1_100)
unsynchronizedCamera.applyControlInput("camera", "zoom", {
  kind: "attribute", name: "radius", delta: -6,
}, 1_120)
const unorderedPreset = unsynchronizedCamera.receiveSnapshot({
  actor: "camera", sampled_at_ms: 1_150, values: {yaw: 0, pitch: 0, radius: 16},
  change_rates: {yaw: 0, pitch: 0, radius: 0}, reconciliation: "client_authoritative",
  course: {...delayedPresetCourse, origin: {yaw: 0, pitch: 0, radius: 16}},
}, {clientNowMs: 1_150, serverMinusClientMs: null})
assert.equal(unorderedPreset.ignoredClientAuthoritativeSnapshot, true,
  "an unsynchronized course cannot supersede client-authoritative input")
assert.deepEqual(unsynchronizedCamera.getState("camera", 1_200).values, {yaw: 0, pitch: -9, radius: 10})

// Even a newer server course cannot supersede client authority.
const newerPreset = unsynchronizedCamera.receiveSnapshot({
  actor: "camera", sampled_at_ms: 1_300, values: {yaw: 0, pitch: 0, radius: 16},
  change_rates: {yaw: 0, pitch: 0, radius: 0}, reconciliation: "client_authoritative",
  course: {...delayedPresetCourse, id: "new-preset", started_at: 1_300,
    origin: {yaw: 0, pitch: 0, radius: 16}},
}, {clientNowMs: 1_300, serverMinusClientMs: 0})
assert.equal(newerPreset.ignoredClientAuthoritativeSnapshot, true)
assert.notEqual(newerPreset.state.courseId, "new-preset")

for (const localAction of ["course", "displacement"]) {
  const adapter = createActorAdapter()
  adapter.attachActor("camera", {
    values: {yaw: 0, pitch: 0}, sampledAtMs: 1_000, reconciliation: "client_authoritative",
  })
  if (localAction === "course") {
    adapter.startCourse("camera", {...delayedPresetCourse, id: "local-course"}, {
      nowMs: 1_100, startedAtMs: 1_100,
    })
  } else {
    adapter.applyDisplacement("camera", {yaw: 0, pitch: -6}, 1_100)
  }
  const received = adapter.receiveSnapshot({
    actor: "camera", sampled_at_ms: 1_150, values: {yaw: 0, pitch: 0},
    change_rates: {yaw: 0, pitch: 0}, reconciliation: "client_authoritative", course: delayedPresetCourse,
  }, {clientNowMs: 1_150, serverMinusClientMs: null})
  assert.equal(received.ignoredClientAuthoritativeSnapshot, true, `${localAction} is client input too`)
  assert.deepEqual(adapter.getState("camera", 1_200).values,
    localAction === "course" ? {yaw: 9, pitch: 0} : {yaw: 0, pitch: -6})
}

const activeCourseAdapter = createActorAdapter()
activeCourseAdapter.attachActor("camera", {
  values: {yaw: 0, pitch: 0}, changeRates: {yaw: 0, pitch: 0},
  changeRateBases: {yaw: 90, pitch: 90}, boundaries: {}, vectors: {}, sampledAtMs: 1_000,
  reconciliation: "client_authoritative",
  controls: {
    camera_pitch: {
      type: "keyboard",
      inputs: [{actor: "camera", kind: "attribute", name: "pitch"}],
    },
  },
})
activeCourseAdapter.startCourse("camera", delayedPresetCourse, {
  nowMs: 1_000, startedAtMs: 1_000, baseRates: {yaw: 90, pitch: 90},
})
activeCourseAdapter.applyControlInput("camera", "camera_pitch", {
  kind: "attribute", name: "pitch", change_rate: -90,
}, 1_100)
assert.deepEqual(activeCourseAdapter.getState("camera", 1_200).values, {yaw: 9, pitch: -9},
  "client-authoritative input cancels a course so it cannot restore server-owned rates")

const furthestProgressAdapter = createActorAdapter()
furthestProgressAdapter.attachActor("pilot", {
  values: {x: 0}, changeRates: {x: 0}, boundaries: {x: [0, 100]},
  vectors: {position: ["x"]}, sampledAtMs: 1_000,
  reconciliation: {policy: "furthest_progress", snap_window_ms: 500},
})
const localHold = {
  id: "hold-1", started_at: 1_000, origin: {x: 0}, repeat: false,
  steps: [{actions: [{attribute: "x", factors: {add: 0, milliseconds: 1}, options: {}}], completion: "all"}],
}
furthestProgressAdapter.startCourse("pilot", localHold, {nowMs: 1_000, startedAtMs: 1_000})
const serverHold = furthestProgressAdapter.receiveSnapshot({
  actor: "pilot", sampled_at_ms: 1_100, values: {x: 20}, change_rates: {x: 0},
  change_rate_bases: {x: 10},
  boundaries: {x: [0, 100]}, vectors: {position: ["x"]},
  reconciliation: {policy: "furthest_progress", snap_window_ms: 500},
  course: {...localHold, started_at: 1_050, origin: {x: 20}},
}, {clientNowMs: 1_100, serverMinusClientMs: 0})
assert.equal(serverHold.accepted, true,
  "furthest-progress accepts the server endpoint when its same-id replacement course has a different origin")
assert.equal(furthestProgressAdapter.getState("pilot", 1_100).values.x, 20,
  "the browser adopts the selected server endpoint instead of suppressing it by course id")

const explicitServerWinnerAdapter = createActorAdapter()
explicitServerWinnerAdapter.attachActor("pilot", {
  values: {x: 10}, changeRates: {x: 0}, boundaries: {x: [0, 100]},
  vectors: {position: ["x"]}, sampledAtMs: 1_000,
  reconciliation: {policy: "furthest_progress", snap_window_ms: 1_000},
})
explicitServerWinnerAdapter.startCourse("pilot", {
  ...localHold, id: "old-course", started_at: 1_000, origin: {x: 10},
}, {nowMs: 1_000, startedAtMs: 1_000})
const selectedServerEndpoint = explicitServerWinnerAdapter.receiveSnapshot({
  actor: "pilot", sampled_at_ms: 1_100, values: {x: 11}, change_rates: {x: 5},
  boundaries: {x: [0, 100]}, vectors: {position: ["x"]},
  reconciliation: {policy: "furthest_progress", snap_window_ms: 1_000},
  furthest_progress_winner: "server",
  course: {
    id: "new-course", started_at: 1_100, origin: {x: 11}, repeat: false,
    steps: [{actions: [{attribute: "x", factors: {rate: 5, milliseconds: 1_000}, options: {}}], completion: "all"}],
  },
}, {clientNowMs: 1_600, serverMinusClientMs: 50, threshold: 1_000})
assert.equal(selectedServerEndpoint.accepted, true)
assert.equal(explicitServerWinnerAdapter.getState("pilot", 1_600).values.x, 13.75,
  "an explicit server-winner correction advances the course to the current time")
assert.equal(explicitServerWinnerAdapter.getState("pilot", 1_600).changeRates.x, 5,
  "the new configured course retains its own rate")
