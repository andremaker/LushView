import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {advanceAttributes, createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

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
  const adapter = createActorAdapter()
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
  assert.equal(adapter.getState("course-actor", 200).values.x, 20)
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
    reconciliation: {mode: "client_responsive", snap_window_ms: 1},
  }), {clientNowMs: 200, serverMinusClientMs: 1_000, threshold: 1})

  assert.equal(corrected.vectorActions.motion.action, "snap",
    "a new id invokes reconciliation, but the id itself does not choose snap")
  assert.equal(adapter.getState("course-actor", 200).values.x, 15)
  assert.equal(adapter.getState("course-actor", 300).values.x, 25,
    "correction preserves the replacement course's resolved action factors and elapsed time")
}
