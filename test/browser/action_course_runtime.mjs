import assert from "node:assert/strict"
import {advanceActionCourse, startActionCourse} from "../../priv/static/assets/js/lush_action_course.js"

function course(steps, {id = "test", startedAt = 0, origin = {x: 0}, repeat = false} = {}) {
  const wireSteps = steps.map(item => item.actions ? item : {actions: [item], completion: "all"})
  return {id, started_at: startedAt, origin, repeat, steps: wireSteps}
}

function action(attribute, factors, options = {}) {
  return {attribute, factors, options}
}

function vectorAction(vector, attributes, factors, options = {}) {
  return {...action(vector, factors, options), attributes}
}

function step(actions, completion = "all") {
  return {actions, completion}
}

function runtime(definition, {baseRates = {}, boundaries = {}} = {}) {
  return startActionCourse(definition, {baseRates, boundaries})
}

function advance(cursor, values, elapsedMs) {
  const currentValues = Object.fromEntries(Object.keys(cursor.definition.origin).map(attribute => [
    attribute,
    values[attribute],
  ]))
  return advanceActionCourse(cursor, currentValues, elapsedMs)
}

{
  let cursor = runtime(course([
    action("x", {add: 10, milliseconds: 1_000}),
  ], {origin: {x: 0, y: 0}}))

  let sample = advance(cursor, {x: 0, y: 0}, 500)
  cursor = sample.cursor
  assert.deepEqual(sample, {
    values: {x: 5, y: 0},
    changeRates: {x: 10, y: 0},
    completed: false,
    cursor,
  })
  sample = advance(cursor, {x: 5, y: 0}, 500)
  cursor = sample.cursor
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 10, y: 0},
    changeRates: {x: 0, y: 0},
    completed: true,
  })
}

{
  const cursor = runtime(course([
    action("x", {base_rate: 0.5, milliseconds: 1_000}),
  ]), {baseRates: {x: 20}})

  const sample = advance(cursor, {x: 0, y: 0}, 250)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 2.5},
    changeRates: {x: 10},
    completed: false,
  })
}

{
  const cursor = runtime(course([
    action("x", {target: 40, rate: 20}),
  ]))

  const sample = advance(cursor, {x: 0, y: 0}, 1_000)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 20},
    changeRates: {x: 20},
    completed: false,
  })
}

{
  let cursor = runtime(course([
    action("x", {add: 10, milliseconds: 100}),
    action("x", {target: 40, milliseconds: 300}),
  ]))

  let sample = advance(cursor, {x: 0, y: 0}, 250)
  cursor = sample.cursor
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 25},
    changeRates: {x: 100},
    completed: false,
  }, "target resolves from the value at the later action's start")
  sample = advance(cursor, {x: 25, y: 0}, 150)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 40},
    changeRates: {x: 0},
    completed: true,
  })
}

{
  const cursor = runtime(course([
    step([
      action("x", {add: 10, milliseconds: 100}),
      action("y", {add: 20, milliseconds: 200}),
    ], "any"),
    action("x", {add: 10, milliseconds: 100}),
  ], {origin: {x: 0, y: 0}}))

  const sample = advance(cursor, {x: 0, y: 0}, 100)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 10, y: 10},
    changeRates: {x: 100, y: 0},
    completed: false,
  }, "the shorter action advances the step and cancels its concurrent partner")
}

{
  const cursor = runtime(course([
    action("x", {add: 10, milliseconds: 100}),
  ], {repeat: true}))

  const sample = advance(cursor, {x: 0, y: 0}, 250)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 25},
    changeRates: {x: 100},
    completed: false,
  }, "repeat resolves the next cycle from the current value")
}

{
  const clamped = runtime(course([
    action("x", {add: 20, milliseconds: 100}),
  ]), {boundaries: {x: [0, 10]}})
  const clampedSample = advance(clamped, {x: 0, y: 0}, 75)
  assert.deepEqual({values: clampedSample.values, changeRates: clampedSample.changeRates, completed: clampedSample.completed}, {
    values: {x: 10},
    changeRates: {x: 0},
    completed: false,
  })

  const stopped = runtime(course([
    action("x", {add: 20, milliseconds: 100}, {on_boundary: "stop_action"}),
  ]), {boundaries: {x: [0, 10]}})
  const stoppedSample = advance(stopped, {x: 0, y: 0}, 75)
  assert.deepEqual({values: stoppedSample.values, changeRates: stoppedSample.changeRates, completed: stoppedSample.completed}, {
    values: {x: 10},
    changeRates: {x: 0},
    completed: true,
  })
}

{
  const cursor = runtime(course([
    action("x", {add: 0, rate: 10}),
  ], {repeat: true, origin: {x: 5}}))

  const sample = advance(cursor, {x: 5, y: 0}, 1_000)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 5},
    changeRates: {x: 0},
    completed: true,
  }, "a zero-duration repeating course is inert, matching the server runtime")
}

{
  const skipped = runtime(course([
    action("x", {add: 0, rate: 10}),
    action("x", {add: 10, milliseconds: 100}),
  ]))
  const skippedSample = advance(skipped, {x: 0, y: 0}, 50)
  assert.deepEqual({values: skippedSample.values, changeRates: skippedSample.changeRates, completed: skippedSample.completed}, {
    values: {x: 5},
    changeRates: {x: 100},
    completed: false,
  }, "the default zero policy skips an amount/rate no-op step")

  const ended = runtime(course([
    action("x", {add: 0, rate: 10}, {on_zero: "end_course"}),
    action("x", {add: 10, milliseconds: 100}),
  ]))
  const endedSample = advance(ended, {x: 0, y: 0}, 50)
  assert.deepEqual({values: endedSample.values, changeRates: endedSample.changeRates, completed: endedSample.completed}, {
    values: {x: 0},
    changeRates: {x: 0},
    completed: true,
  }, "explicit end_course finishes on a zero amount/rate action")
}

{
  const skippedGroup = runtime(course([
    step([
      action("x", {add: 0, rate: 10}),
      action("y", {add: 10, milliseconds: 100}),
    ]),
    action("x", {add: 5, milliseconds: 100}),
  ], {origin: {x: 0, y: 0}}))
  const skippedGroupSample = advance(skippedGroup, {x: 0, y: 0}, 50)
  assert.deepEqual({values: skippedGroupSample.values, changeRates: skippedGroupSample.changeRates}, {
    values: {x: 2.5, y: 0},
    changeRates: {x: 50, y: 0},
  }, "a zero action skips its concurrent group and starts the next step")

  const endedGroup = runtime(course([
    step([
      action("x", {add: 0, rate: 10}),
      action("y", {add: 0, rate: 10}, {on_zero: "end_course"}),
      action("z", {add: 10, milliseconds: 100}),
    ]),
    action("z", {add: 10, milliseconds: 100}),
  ], {origin: {x: 0, y: 0, z: 0}}))
  const endedGroupSample = advance(endedGroup, {x: 0, y: 0, z: 0}, 50)
  assert.deepEqual({values: endedGroupSample.values, changeRates: endedGroupSample.changeRates, completed: endedGroupSample.completed}, {
    values: {x: 0, y: 0, z: 0},
    changeRates: {x: 0, y: 0, z: 0},
    completed: true,
  }, "end_course has priority over skip_step and cancels concurrent actions")
}

{
  const timedPause = runtime(course([
    action("x", {add: 0, milliseconds: 100}, {on_zero: "end_course"}),
    action("x", {add: 10, milliseconds: 100}),
  ]))
  let sample = advance(timedPause, {x: 0, y: 0}, 50)
  assert.equal(sample.completed, false, "an explicit timed no-op is not an on_zero event")
  sample = advance(sample.cursor, sample.values, 50)
  assert.equal(sample.completed, false)
  sample = advance(sample.cursor, sample.values, 50)
  assert.equal(sample.values.x, 5, "a timed pause proceeds into its following step")
}

assert.throws(() => runtime(course([
  action("x", {add: 0, rate: 10}, {on_zero: "continue"}),
])), /on_zero must be/)

{
  let cursor = runtime(course([
    action("x", {add: 10, milliseconds: 1_000}),
  ]))

  let sample = advance(cursor, {x: 0, y: 0}, 500)
  cursor = sample.cursor
  assert.deepEqual(sample.values, {x: 5})
  sample = advance(cursor, {x: 20, y: 0}, 500)
  cursor = sample.cursor
  assert.deepEqual(sample.values, {x: 25},
    "advancement applies the saved action progress to the latest logical value")
  assert.deepEqual(advance(cursor, {x: 20, y: 0}, -250).values, {x: 20},
    "backward timestamps do not rewind the course cursor")
}

assert.throws(() => runtime(course([
  action("missing", {add: 1, milliseconds: 100}),
])), /unknown attribute/)

assert.throws(() => runtime(course([
  action("x", {add: 1, target: 2}),
])), /distinct factor categories/)

assert.throws(() => runtime(course([
  action("x", {add: 10, milliseconds: 100}),
  action("x", {add: 10, rate: 0}),
])), /positive.*rate|rate.*positive/i,
"static invalid factors in any step fail course installation")
assert.throws(() => runtime(course([
  action("x", {add: 10, milliseconds: 100}),
  action("x", {add: 10, base_rate: 0.5}),
])), /baseRates\.x must be positive and finite/,
"base-rate actions in any step require a configured base rate at installation")

{
  const negativeAmount = runtime(course([
    action("x", {add: -10, rate: 5}),
  ]))
  const negativeSample = advance(negativeAmount, {x: 0, y: 0}, 1_000)
  assert.deepEqual({values: negativeSample.values, changeRates: negativeSample.changeRates, completed: negativeSample.completed}, {
    values: {x: -5},
    changeRates: {x: -5},
    completed: false,
  }, "amount direction signs the positive rate magnitude")

  const zeroAmount = runtime(course([
    action("x", {add: 0, rate: 5}),
  ]))
  const zeroSample = advance(zeroAmount, {x: 3, y: 0}, 100)
  assert.deepEqual({values: zeroSample.values, changeRates: zeroSample.changeRates, completed: zeroSample.completed}, {
    values: {x: 3},
    changeRates: {x: 0},
    completed: true,
  }, "a zero amount has no effective direction or rate")

  assert.throws(() => runtime(course([
    action("x", {add: 10, rate: 0}),
  ])), /positive.*rate|rate.*positive/i,
  "an invalid first action fails course installation clearly")
  assert.throws(() => runtime(course([
    action("x", {add: -10, rate: -5}),
  ])), /positive.*rate|rate.*positive/i,
  "amount direction is supplied by amount rather than a negative rate magnitude")
}

{
  const cursor = runtime(course([
    action("x", {add: -1e308, rate: 1e308}),
    action("x", {target: 1e308, base_rate: 1}),
  ]), {baseRates: {x: 1e308}})
  const sample = advance(cursor, {x: 0, y: 0}, 1_000)
  assert.equal(sample.completed, true,
    "a target delta that overflows from a later step invalidates instead of throwing from frame advancement")
  assert.equal(sample.values.x, -1e308, "invalid later actions keep the value reached before that step")
  assert.equal(sample.changeRates.x, 0, "invalidating a course zeros its current rates")
  assert.equal(sample.invalidReason, "derived amount must be finite")
}

{
  const signedRate = runtime(course([
    action("x", {rate: -10, milliseconds: 1_000}),
  ]))
  const rateSample = advance(signedRate, {x: 0, y: 0}, 500)
  assert.deepEqual({values: rateSample.values, changeRates: rateSample.changeRates}, {
    values: {x: -5},
    changeRates: {x: -10},
  }, "rate plus time preserves the declared signed rate")

  const zeroRate = runtime(course([
    action("x", {rate: 0, milliseconds: 1_000}),
  ]))
  const waitSample = advance(zeroRate, {x: 4, y: 0}, 500)
  assert.deepEqual({values: waitSample.values, changeRates: waitSample.changeRates, completed: waitSample.completed}, {
    values: {x: 4},
    changeRates: {x: 0},
    completed: false,
  }, "zero signed rate with time remains a timed no-op")

  const negativeAmount = runtime(course([
    action("x", {add: -10, milliseconds: 1_000}),
  ]))
  const amountSample = advance(negativeAmount, {x: 0, y: 0}, 500)
  assert.deepEqual({values: amountSample.values, changeRates: amountSample.changeRates}, {
    values: {x: -5},
    changeRates: {x: -10},
  }, "amount plus time derives rate direction from amount")
}

{
  const negativeBaseRate = runtime(course([
    action("x", {base_rate: -0.5, milliseconds: 1_000}),
  ]), {baseRates: {x: 20}})
  const negativeBaseSample = advance(negativeBaseRate, {x: 0, y: 0}, 500)
  assert.deepEqual({values: negativeBaseSample.values, changeRates: negativeBaseSample.changeRates}, {
    values: {x: -5},
    changeRates: {x: -10},
  }, "base rate plus time preserves the signed configured-rate multiplier")

  const negativeAmount = runtime(course([
    action("x", {add: -10, base_rate: 0.5}),
  ]), {baseRates: {x: 20}})
  const negativeBaseAmountSample = advance(negativeAmount, {x: 0, y: 0}, 500)
  assert.deepEqual({values: negativeBaseAmountSample.values, changeRates: negativeBaseAmountSample.changeRates}, {
    values: {x: -5},
    changeRates: {x: -10},
  }, "amount plus base rate applies the amount's direction to a positive magnitude")

  assert.throws(() => runtime(course([
    action("x", {add: -10, base_rate: -0.5}),
  ]), {baseRates: {x: 20}}), /positive.*rate|rate.*positive/i)
}

{
  const cursor = runtime(course([
    step([
      vectorAction("position", ["x", "y"], {add: [40, -20], milliseconds: 500}),
      vectorAction("offset", ["u", "v"], {rate: [10, -20], milliseconds: 1_000}),
      vectorAction("goal", ["p", "q"], {target: [20, -10], rate: [10, 5]}),
      vectorAction("scaled", ["m", "n"], {base_rate: [0.5, 0.25], milliseconds: 1_000}),
    ]),
  ], {origin: {x: 0, y: 0, u: 10, v: 20, p: 0, q: 0, m: 0, n: 0}}), {
    baseRates: {m: 20, n: 80},
  })

  const sample = advance(cursor, {x: 0, y: 0, u: 10, v: 20, p: 0, q: 0, m: 0, n: 0}, 250)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates}, {
    values: {x: 20, y: -10, u: 12.5, v: 15, p: 2.5, q: -1.25, m: 2.5, n: 5},
    changeRates: {x: 80, y: -40, u: 10, v: -20, p: 10, q: -5, m: 10, n: 20},
  }, "vector factors map to dimensions of any matching actor vector")
}

{
  const cursor = runtime(course([
    vectorAction("position", ["x", "y"], {add: [10, 20], rate: [10, 5]}),
  ], {origin: {x: 0, y: 0}}))

  const sample = advance(cursor, {x: 0, y: 0}, 1_000)
  assert.deepEqual({values: sample.values, changeRates: sample.changeRates, completed: sample.completed}, {
    values: {x: 10, y: 5},
    changeRates: {x: 0, y: 5},
    completed: false,
  }, "a vector action waits for its slowest dimension")
}

{
  const definition = course([
    vectorAction("position", ["x", "y"], {add: [10], milliseconds: 500}),
  ], {origin: {x: 0, y: 0}})
  assert.throws(() => runtime(definition), /must match the action vector dimensions/)
}

{
  const cursor = runtime(course([
    step([
      vectorAction("position", ["x", "y"], {add: [10, 20], rate: [10, 10]}),
      action("z", {add: 15, milliseconds: 1_500}),
    ], "any"),
  ], {origin: {x: 0, y: 0, z: 0}}))

  const sample = advance(cursor, {x: 0, y: 0, z: 0}, 1_500)
  assert.deepEqual({values: sample.values, completed: sample.completed}, {
    values: {x: 10, y: 15, z: 15},
    completed: true,
  }, "any completion applies to whole vector actions rather than individual dimensions")
}

for (const factor of [{rate: 12}, {base_rate: 1}]) {
  let cursor = runtime(course([action("y", {...factor, milliseconds: 750}, {acceleration: -32})],
    {origin: {y: 0}}), {baseRates: {y: 12}})
  let values = {y: 0}
  for (const [elapsed, expectedY, expectedRate] of [[250, 2, 4], [250, 2, -4], [250, 0, 0]]) {
    const result = advance(cursor, values, elapsed)
    assert.ok(Math.abs(result.values.y - expectedY) < 1e-9)
    assert.ok(Math.abs(result.changeRates.y - expectedRate) < 1e-9)
    cursor = result.cursor
    values = result.values
  }
}

{
  const cursor = runtime(course([action("y", {target: 2, rate: 12}, {acceleration: -32})],
    {origin: {y: 0}}))
  const result = advance(cursor, {y: 0}, 250)
  assert.ok(Math.abs(result.values.y - 2) < 1e-9)
  assert.equal(result.completed, true)
}

for (const [start, rate, acceleration, boundary] of [[0, 48, -96, 0], [100, -48, 96, 100]]) {
  let cursor = runtime(course([action("y", {rate, milliseconds: 1500},
    {acceleration, on_boundary: "stop_action"})], {origin: {y: start}}), {boundaries: {y: [0, 100]}})
  let values = {y: start}
  let sample
  for (let tick = 0; tick < 100; tick++) {
    sample = advance(cursor, values, 17)
    cursor = sample.cursor
    values = sample.values
  }
  assert.equal(sample.completed, true)
  assert.equal(values.y, boundary, "a boundary stop records the exact boundary")
  assert.equal(sample.changeRates.y, 0)
}

{
  const cursor = runtime(course([action("y", {rate: 2, milliseconds: 500},
    {on_boundary: "stop_action"})], {origin: {y: 0}}), {boundaries: {y: [0, 10]}})
  const sample = advance(cursor, {y: 0}, 500)
  assert.equal(sample.completed, true)
  assert.equal(sample.values.y, 1, "a duration stop does not snap to a boundary")
}

{
  const definition = {...course([action("y", {rate: 20, milliseconds: 1000})], {origin: {y: 0}}),
    boundary_policies: {y: "stop_action"}}
  const sample = advance(runtime(definition, {boundaries: {y: [0, 10]}}), {y: 0}, 750)
  assert.equal(sample.completed, true)
  assert.equal(sample.values.y, 10)
  const override = {...definition, steps: [{completion: "all", actions: [
    action("y", {rate: 20, milliseconds: 1000}, {on_boundary: "clamp"}),
  ]}]}
  assert.equal(advance(runtime(override, {boundaries: {y: [0, 10]}}), {y: 0}, 750).completed, false)
  assert.throws(() => runtime({...definition, boundary_policies: {y: "invalid"}}), TypeError)
}

{
  const definition = {...course([vectorAction("position", ["x", "y"],
    {rate: [20, 20], milliseconds: 1000})], {origin: {x: 0, y: 0}}),
    boundary_policies: {y: "stop_action"}}
  const sample = advance(runtime(definition, {boundaries: {x: [0, 100], y: [0, 10]}}), {x: 0, y: 0}, 750)
  assert.deepEqual(sample.values, {x: 15, y: 10})
  assert.deepEqual(sample.changeRates, {x: 20, y: 0})
  assert.equal(sample.completed, false)
}

console.log("Action course runtime tests passed")
