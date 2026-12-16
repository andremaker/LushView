import assert from "node:assert/strict"
import {createActorAdapter} from "./support/actor_protocol.js"
import {readFileSync} from "node:fs"
import {advanceAttributes, createActorRuntime} from "../../priv/static/assets/js/lush_actor_runtime.js"

{
  const adapter = createActorAdapter()
  adapter.attachActor("camera", {
    values: {yaw: 10, radius: 4}, changeRates: {yaw: 0, radius: 0},
    boundaries: {yaw: [-90, 90]}, sampledAtMs: 0,
    controls: {look: {enabled: true, inputs: [{actor: "camera", kind: "attribute", name: "yaw"}]}},
  })
  assert.equal(adapter.applyControlInput("camera", "look", {kind: "attribute", name: "yaw", delta: 7}, 10).state.values.yaw, 17)
  assert.equal(adapter.applyControlInput("camera", "look", {kind: "attribute", name: "yaw", delta: 100}, 20).state.values.yaw, 90)
  assert.equal(adapter.getState("camera", 30).values.yaw, 90)
}

const fixtures = JSON.parse(readFileSync(new URL("../fixtures/attribute_runtime_parity.json", import.meta.url)))

for (const fixture of fixtures.cases) {
  const result = advanceAttributes({
    values: fixture.initial_values,
    changeRates: fixture.change_rates,
    boundaries: fixture.boundaries,
    elapsedMs: fixture.elapsed_ms,
  })

  assert.deepEqual(result.values, fixture.expected_values, `${fixture.name}: values`)
  assert.deepEqual(result.changeRates, fixture.expected_change_rates, `${fixture.name}: effective change rates`)
}

{
  const adapter = createActorAdapter()
  adapter.attachActor("movement-actor", {
    values: {x: 0, y: 0, z: 0},
    changeRateBases: {x: 68, y: 68, z: 68},
    vectors: {movement: ["x", "y", "z"]},
    reconciliation: "client_responsive",
  })

  const rejectedSampleReply = adapter.receiveSnapshot({
    actor: "movement-actor",
    sampled_at_ms: 200,
    values: {x: 0, y: 0, z: 0},
    change_rates: {x: 0, y: 0, z: 0},
  }, {clientNowMs: 200})

  assert.equal(rejectedSampleReply.accepted, true,
    "partial rejected-sample replies reuse the registered movement vector when deriving reconciliation thresholds")
}

function courseSnapshot({
  sampledAt,
  value,
  course,
  rate = 0,
  reconciliation = "server_authoritative",
}) {
  return {
    actor: "course-actor",
    sampled_at_ms: sampledAt,
    values: {x: value},
    change_rates: {x: rate},
    change_rate_bases: {x: 100},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    reconciliation,
    course,
  }
}

function linearCourse(id, startedAt, origin, factors = {add: 100, milliseconds: 1_000}) {
  return {
    id,
    started_at: startedAt,
    origin: {x: origin},
    repeat: false,
    steps: [{actions: [{attribute: "x", factors, options: {}}], completion: "all"}],
  }
}

{
  const adapter = createActorAdapter()
  const snapshot = courseSnapshot({
    sampledAt: 1_200,
    value: 20,
    course: linearCourse("rise", 1_000, 0),
    rate: 100,
  })
  snapshot.change_rate_bases = {x: null}
  snapshot.vectors = {}
  const first = adapter.receiveSnapshot(snapshot, {clientNowMs: 200, serverMinusClientMs: 1_000})

  assert.equal(first.accepted, true)
  assert.equal(adapter.getState("course-actor", 700).values.x, 70,
    "a serialized action course advances locally between server snapshots")
}

{
  const updates = []
  const adapter = createActorAdapter({onState: (...update) => updates.push(update)})
  const course = linearCourse("same-id", 1_000, 0, {target: 100, milliseconds: 1_000})
  adapter.receiveSnapshot(courseSnapshot({sampledAt: 1_200, value: 20, course, rate: 100}), {
    clientNowMs: 200,
    serverMinusClientMs: 1_000,
  })

  const ignored = adapter.receiveSnapshot(courseSnapshot({
    sampledAt: 1_200,
    value: 15,
    course: {...course, started_at: 9_000},
    rate: 0,
  }), {clientNowMs: 200, serverMinusClientMs: 1_000})

  assert.equal(ignored.ignoredCourseSnapshot, true,
    "an unchanged course id ignores snapshot values, rates, and reconciliation metadata")
  assert.deepEqual(ignored.serverSample.values, {x: 15},
    "same-course samples still refresh telemetry with the latest server values")
  assert.equal(adapter.getState("course-actor", 200).values.x, 20)
  assert.equal(adapter.getState("course-actor", 200).courseId, "same-id",
    "observing a server sample does not replace the locally running course")
  assert.equal(updates.length, 1,
    "observing a same-course server sample does not publish state or reconcile the actor")
  assert.equal(adapter.getState("course-actor", 300).values.x, 30,
    "the active action retains its original resolved rate and cursor")
}

{
  const adapter = createActorAdapter()
  const course = linearCourse("removed-course", 1_000, 0)
  adapter.receiveSnapshot(courseSnapshot({sampledAt: 1_200, value: 20, course, rate: 100}), {
    clientNowMs: 200,
    serverMinusClientMs: 1_000,
  })

  const removed = adapter.receiveSnapshot(courseSnapshot({
    sampledAt: 1_300,
    value: 20,
    course: null,
    rate: 100,
  }), {clientNowMs: 300, serverMinusClientMs: 1_000})

  assert.equal(removed.accepted, true)
  assert.equal(removed.state.courseActive, false)
  assert.equal(removed.state.changeRates.x, 0,
    "removing a course clears its current rate instead of returning to legacy extrapolation")
  assert.equal(adapter.getState("course-actor", 400).values.x, 20,
    "a removed course does not keep advancing the actor")
}

{
  const adapter = createActorAdapter()
  const course = linearCourse("late-clock", 1_000, 0)
  adapter.receiveSnapshot(courseSnapshot({sampledAt: 1_200, value: 20, course, rate: 100}), {
    clientNowMs: 200,
    serverMinusClientMs: null,
  })
  assert.equal(adapter.getState("course-actor", 400).values.x, 40,
    "the course progresses locally before clock synchronization")

  adapter.setServerClockOffset(1_050, 400)
  assert.equal(adapter.getState("course-actor", 400).values.x, 45,
    "a late clock estimate catches the course up without waiting for another snapshot")

  assert.equal(adapter.getState("course-actor", 500).values.x, 55)
  adapter.setServerClockOffset(800, 500)
  assert.equal(adapter.getState("course-actor", 500).values.x, 55)
  assert.equal(adapter.getState("course-actor", 600).values.x, 65,
    "a later lower offset does not rewind the course cursor")
}

{
  const updates = []
  const adapter = createActorAdapter({onState: (...update) => updates.push(update)})
  adapter.attachActor("course-actor", {
    values: {x: 0},
    changeRates: {x: 0},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 1_000,
    reconciliation: "client_responsive",
  })
  const course = linearCourse("unsynced-local", 1_000, 0)
  adapter.startCourse("course-actor", course, {nowMs: 1_000, startedAtMs: 1_000})
  assert.equal(adapter.getState("course-actor", 1_200).values.x, 20)

  adapter.setServerClockOffset(500_000, 1_300)
  assert.equal(adapter.getState("course-actor", 1_300).values.x, 30,
    "clock sync rebases an unsynchronized course without adding the server clock offset as elapsed time")

  const updatesBeforeSameCourseSample = updates.length
  const sameCourse = adapter.receiveSnapshot(courseSnapshot({
    sampledAt: 501_300,
    value: 30,
    course: linearCourse("unsynced-local", 501_000, 0),
    rate: 100,
    reconciliation: "client_responsive",
  }), {
    clientNowMs: 1_300,
    serverMinusClientMs: 500_000,
  })

  assert.equal(sameCourse.ignoredCourseSnapshot, true)
  assert.equal(adapter.getState("course-actor", 1_300).values.x, 30,
    "a same-course snapshot does not snap or restart the rebased local course")
  assert.equal(updates.length, updatesBeforeSameCourseSample,
    "same-course server telemetry does not publish a reconciliation update")
  assert.equal(adapter.getState("course-actor", 1_400).values.x, 40,
    "the locally presented course continues from its pre-sync elapsed time")
}

{
  const runtime = createActorRuntime({
    values: {x: 80},
    changeRates: {x: 10},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 1_200,
  })
  const snapped = runtime.receive({
    sampled_at_ms: 1_000,
    values: {x: 0},
    change_rates: {x: 10},
  }, {
    clientNowMs: 1_200,
    serverMinusClientMs: 0,
    threshold: 1,
  })
  assert.equal(snapped.vectorActions.motion.action, "snap")
  assert.equal(runtime.sample(1_200).values.x, 0,
    "the rendered logical actor adopts the raw server position")

  assert.equal(runtime.reportSample(1_250).values.x, 80.5,
    "reports use the pre-snap trajectory during the server-sample-age recovery window")
  runtime.setChangeRates({x: 20}, 1_300)
  assert.equal(runtime.reportSample(1_350).values.x, 82,
    "input rate changes advance the pre-snap reporting trajectory")
  assert.equal(runtime.reportSample(1_399).values.x, 82.98,
    "the recovery trajectory remains active up to its client-side deadline")
  assert.equal(runtime.reportSample(1_400).values.x, 3,
    "the report switches to the snapped logical actor when the recovery interval expires")
}

{
  const adapter = createActorAdapter()
  adapter.attachActor("corrected-actor", {
    values: {x: 80},
    changeRates: {x: 0},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    reconciliation: "client_responsive",
  })
  const phases = []
  const result = adapter.receiveSnapshot({
    actor: "corrected-actor",
    sampled_at_ms: 0,
    values: {x: 0},
    change_rates: {x: 0},
    vectors: {motion: ["x"]},
    reconciliation: "client_responsive",
  }, {
    clientNowMs: 100,
    serverMinusClientMs: 0,
    threshold: 1,
    beforeClientCorrection(correction) {
      phases.push({phase: "before", ...correction})
      assert.equal(adapter.getState("corrected-actor", 100).values.x, 80,
        "beforeClientCorrection runs before the client state is changed")
    },
    afterClientCorrection(correction) {
      phases.push({phase: "after", ...correction})
      assert.equal(adapter.getState("corrected-actor", 100).values.x, 0,
        "afterClientCorrection runs after the client state is changed")
    },
  })

  assert.equal(result.accepted, true)
  assert.deepEqual(phases.map(({phase}) => phase), ["before", "after"])
  assert.equal(phases[0].effect, "snap")
  assert.deepEqual(phases[0].attributes, ["x"])
  assert.equal(phases[0].threshold, 1)
  assert.equal(phases[0].elapsedMs, 100)
  assert.equal(phases[0].before.values.x, 80)
  assert.equal(phases[1].after.values.x, 0)
}

{
  const adapter = createActorAdapter()
  adapter.attachActor("deferred-actor", {
    values: {x: 80}, changeRates: {x: 0}, boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]}, reconciliation: "client_responsive",
  })
  let beforeCalls = 0
  let afterCalls = 0
  const makeSnapshot = sampledAt => ({
    actor: "deferred-actor", sampled_at_ms: sampledAt,
    values: {x: 0}, change_rates: {x: 0}, vectors: {motion: ["x"]},
    reconciliation: "client_responsive",
  })
  const deferred = adapter.receiveSnapshot(makeSnapshot(0), {
    clientNowMs: 100, serverMinusClientMs: 0, threshold: 1,
    beforeClientCorrection() { beforeCalls += 1; return false },
    afterClientCorrection() { afterCalls += 1 },
  })
  assert.equal(deferred.vectorActions.motion.action, "deferred")
  assert.equal(adapter.getState("deferred-actor", 100).values.x, 80,
    "a false beforeClientCorrection result preserves the client state")
  assert.equal(afterCalls, 0, "deferred corrections do not call afterClientCorrection")

  const applied = adapter.receiveSnapshot(makeSnapshot(1), {
    clientNowMs: 101, serverMinusClientMs: 0, threshold: 1,
    beforeClientCorrection() { beforeCalls += 1 },
    afterClientCorrection() { afterCalls += 1 },
  })
  assert.equal(applied.vectorActions.motion.action, "snap",
    "a later snapshot is reconciled under the configured policy")
  assert.equal(beforeCalls, 2)
  assert.equal(afterCalls, 1)
}

{
  const runtime = createActorRuntime({
    values: {x: 120},
    changeRates: {x: 0},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 1_200,
  })
  runtime.receive({sampled_at_ms: 1_000, values: {x: 0}, change_rates: {x: 0}}, {
    clientNowMs: 1_200,
    serverMinusClientMs: 0,
    threshold: 1,
  })

  runtime.startCourse({
    id: "reverse-to-target",
    repeat: false,
    steps: [{
      actions: [{attribute: "x", factors: {target: 100, base_rate: 1}, options: {}}],
      completion: "all",
    }],
  }, {nowMs: 1_200, startedAtMs: 1_200, baseRates: {x: 10}})

  assert.equal(runtime.reportSample(1_300).values.x, 119,
    "the recovery course resolves its first action from the pre-snap value")
}

{
  const runtime = createActorRuntime({
    values: {x: 80},
    changeRates: {x: 10},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 1_200,
  })
  const snapshot = {sampled_at_ms: 1_000, values: {x: 0}, change_rates: {x: 10}}
  const options = {clientNowMs: 1_200, serverMinusClientMs: 0, threshold: 0}
  runtime.receive(snapshot, options)
  runtime.receive(snapshot, {...options, clientNowMs: 1_300})

  assert.equal(runtime.reportSample(1_400).values.x, 1,
    "a duplicate timestamp cannot restart or extend an active recovery window")
}

{
  const runtime = createActorRuntime({
    values: {x: 80},
    changeRates: {x: 0},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 1_200,
  })
  runtime.receive({sampled_at_ms: 1_000, values: {x: 0}, change_rates: {x: 0}}, {
    clientNowMs: 1_200,
    serverMinusClientMs: 0,
    threshold: 1,
  })
  runtime.receive({sampled_at_ms: 1_300, values: {x: 0}, change_rates: {x: 100}}, {
    clientNowMs: 1_300,
    serverMinusClientMs: 0,
    threshold: 1_000,
    course: {
      id: "server-course",
      started_at: 1_000,
      origin: {x: 0},
      repeat: false,
      steps: [{
        actions: [{attribute: "x", factors: {add: 100, milliseconds: 1_000}, options: {}}],
        completion: "all",
      }],
    },
    baseRates: {x: 100},
  })
  assert.equal(runtime.reportSample(1_350).values.x, 85,
    "a server course update changes the recovery trajectory without changing its deadline")
}

{
  const runtime = createActorRuntime({
    values: {x: 80},
    changeRates: {x: 10},
    boundaries: {x: [0, 200]},
    vectors: {motion: ["x"]},
    sampledAtMs: 200,
  })
  runtime.receive({sampled_at_ms: 1_000_000, values: {x: 0}, change_rates: {x: 10}}, {
    clientNowMs: 200,
    serverMinusClientMs: null,
    threshold: 1,
  })
  assert.equal(runtime.reportSample(200).values.x, 0,
    "an unsynchronized server timestamp cannot create a recovery interval across clock domains")
}

{
  const adapter = createActorAdapter()
  const oldCourse = linearCourse("old", 1_000, 0)
  adapter.receiveSnapshot(courseSnapshot({sampledAt: 1_200, value: 20, course: oldCourse, rate: 100}), {
    clientNowMs: 200,
    serverMinusClientMs: 1_000,
  })
  const replacement = linearCourse("replacement", 1_000, 0, {target: 100, milliseconds: 1_000})
  const corrected = adapter.receiveSnapshot(courseSnapshot({
    sampledAt: 1_200,
    value: 15,
    course: replacement,
    rate: 0,
    reconciliation: {policy: "client_responsive", snap_window_ms: 1},
  }), {clientNowMs: 200, serverMinusClientMs: 1_000, threshold: 1})

  assert.equal(corrected.vectorActions.motion.action, "snap",
    "a new id invokes reconciliation, but the id itself does not choose snap")
  assert.equal(adapter.getState("course-actor", 200).values.x, 15)
  assert.equal(adapter.getState("course-actor", 300).values.x, 25,
    "correction preserves the replacement course's resolved action factors and elapsed time")
}

{
  const adapter = createActorAdapter()
  const moving = {
    id: "moving",
    started_at: 1_000,
    origin: {x: 296.52},
    repeat: true,
    steps: [{actions: [{attribute: "x", factors: {rate: 180, milliseconds: 1_000}, options: {}}], completion: "all"}],
  }
  const movingSnapshot = courseSnapshot({
    sampledAt: 1_000,
    value: 296.52,
    course: moving,
    rate: 180,
    reconciliation: "client_responsive",
  })
  movingSnapshot.boundaries = {x: [40, 360]}
  adapter.receiveSnapshot(movingSnapshot, {
    clientNowMs: 1_000,
    serverMinusClientMs: 0,
  })

  const clientPositionAtPause = adapter.getState("course-actor", 1_175).values.x
  assert.equal(clientPositionAtPause, 328.02)

  const stopSnapshot = courseSnapshot({
    sampledAt: 1_000,
    value: 296.52,
    course: {
      id: "stop",
      started_at: 1_175,
      origin: {x: 296.52},
      repeat: false,
      steps: [{actions: [{attribute: "x", factors: {add: 0, milliseconds: 1}, options: {}}], completion: "all"}],
    },
    rate: 180,
    reconciliation: "client_responsive",
  })
  stopSnapshot.boundaries = {x: [40, 360]}
  const stopped = adapter.receiveSnapshot(stopSnapshot, {
    clientNowMs: 1_175,
    serverMinusClientMs: 0,
    threshold: 90,
  })

  assert.equal(stopped.vectorActions.motion.action, "preserve",
    "the under-threshold stop sample must preserve client position")
  assert.equal(adapter.getState("course-actor", 1_175).values.x, clientPositionAtPause,
    "replacing a course with stop must not rewind to its stale server origin")
  assert.equal(adapter.getState("course-actor", 1_200).values.x, clientPositionAtPause,
    "the stop course holds the preserved client position")
}
