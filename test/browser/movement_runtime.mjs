import assert from "node:assert/strict"
import {createMovement} from "../../priv/static/assets/js/lush_movement.js"

// No document, animation frame scheduler or renderer is installed.
const move = createMovement({
  position: [10, 20], baseSpeed: 100, bounds: [[0, 100], [0, 100]],
  policy: "client-responsive", snapWindowMs: 200, clockOffsetMs: 1000,
})
move.preview("start", [100, 0], 0)
move.receive({id: "start", position: [10, 20], velocity: [100, 0], timestamp: 1000}, 80)
assert.deepEqual(move.sample(100).position, [20, 20])
move.receive({position: [60, 20], velocity: [100, 0], timestamp: 1100}, 150)
assert.deepEqual(move.sample(150).position, [65, 20])
assert.deepEqual(move.sample(600), {position: [100, 20], velocity: [0, 0]})
move.preview("turn", [-100, 0], 600)
move.preview("stop", [0, 0], 655)
assert.deepEqual(move.sample(900).position, [94.5, 20])
move.sample(900).position[0] = 0
assert.equal(move.sample(900).position[0], 94.5)

const patrol = createMovement({position: [0, 0], clockOffsetMs: 1000})
patrol.setCourse({
  id: "patrol", started_at: 1000, origin: [0, 0], repeat: true,
  actions: [{to: [10, 0], duration_ms: 100}, {pause_ms: 50}, {to: [0, 0], duration_ms: 100}],
}, 0)
assert.deepEqual(patrol.sample(125), {position: [10, 0], velocity: [0, 0]})
assert.deepEqual(patrol.sample(300).position, [5, 0])
patrol.preview("stop", [0, 0], 300)
assert.deepEqual(patrol.sample(350).position, [5, 0])
patrol.resolve("stop", false)
assert.deepEqual(patrol.sample(350).position, [10, 0])
