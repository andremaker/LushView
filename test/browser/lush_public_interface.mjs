import assert from "node:assert/strict"
import {
  installLushPublicInterface,
  publishActorState,
  removeActorView,
} from "../../priv/static/assets/js/lush_public_interface.js"

function fixture() {
  const window = {}
  const firstRoot = {}
  const secondRoot = {}
  const api = installLushPublicInterface(window)
  return {window, firstRoot, secondRoot, api}
}

function publish(window, root, value) {
  publishActorState(window, root, "pilot", () => ({
    values: {x: value},
    changeRates: {x: 2},
    sampledAtMs: 125,
  }), {
    config: {
      changeRateBases: {x: 4},
      boundaries: {x: [0, 20]},
      vectors: {movement: ["x"]},
      reconciliation: {mode: "client_responsive", snap_window_ms: 500},
    },
    server: {
      sample: {sampled_at_ms: 100, values: {x: 9}, change_rates: {x: 2}},
      projectedValues: {x: 9.05},
      vectorActions: {movement: {action: "preserve", divergence: 0.5}},
    },
    controls: {definitions: {arrows: {enabled: true}}, inputs: {direction: {x: 1}}},
  })
}

{
  const {window, firstRoot, secondRoot, api} = fixture()
  assert.equal(window.LushView, api)
  assert.equal(api.version, 1)

  publish(window, firstRoot, 7)
  const actor = api.actors.get("pilot", {within: firstRoot})
  assert.deepEqual(actor.state.values, {x: 7})
  assert.deepEqual(actor.config.boundaries, {x: [0, 20]})
  assert.deepEqual(actor.server.sample.values, {x: 9})
  assert.deepEqual(actor.server.vectorActions.movement, {action: "preserve", divergence: 0.5})
  assert.equal(api.actors.get("missing", {within: firstRoot}), null)
}

{
  const {window, firstRoot, secondRoot, api} = fixture()
  const received = []
  const unsubscribe = api.events.on("actor:update", event => received.push(event))
  publish(window, firstRoot, 3)
  publish(window, secondRoot, 5)

  assert.equal(api.actors.get("pilot"), null, "duplicate names require a LiveView root scope")
  assert.deepEqual(api.actors.list().map(actor => actor.state.values.x), [3, 5])
  assert.equal(received.length, 2)
  assert.equal(received[0].root, firstRoot)
  unsubscribe()

  removeActorView(window, firstRoot)
  assert.equal(api.actors.get("pilot").state.values.x, 5)
  assert.equal(api.actors.list({within: firstRoot}).length, 0)
}

console.log("Lush public interface checks passed")
