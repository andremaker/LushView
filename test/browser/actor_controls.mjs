import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createActorAdapter} from "../../priv/static/assets/js/lush_actor_runtime.js"

const parity = JSON.parse(readFileSync(new URL("../fixtures/control_input_parity.json", import.meta.url), "utf8"))

function assertRates(actual, expected, message) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), message)
  for (const [attribute, value] of Object.entries(expected)) {
    assert.ok(Math.abs(actual[attribute] - value) < 1e-9,
      `${message}: ${attribute} expected ${value}, got ${actual[attribute]}`)
  }
}

const updates = []
const adapter = createActorAdapter({onState: (actor, state, meta) => updates.push({actor, state, meta})})
adapter.attachActor("pilot", {
  values: {x: 10, y: 20, opacity: 50},
  changeRates: {x: 0, y: 0, opacity: 0},
  baseChangeRates: {x: 5, y: -5, opacity: 2},
  changeRateBases: {x: 100, y: 200, opacity: 500},
  boundaries: {x: [0, 100], y: [0, 100], opacity: [0, 100]},
  vectors: {position: ["x", "y"]},
  controls: {
    arrows: {
      type: "keyboard",
      enabled: true,
      resume_held_keys: true,
      inputs: [{actor: "pilot", kind: "vector", name: "position"}],
    },
    gamepad: {
      type: "gamepad",
      enabled: true,
      resume_held_keys: false,
      inputs: [{actor: "pilot", kind: "vector", name: "position"}],
    },
    opacity_slider: {
      type: "range",
      enabled: true,
      inputs: [{actor: "pilot", kind: "attribute", name: "opacity"}],
    },
  },
  sampledAtMs: 1000,
})

const diagonal = adapter.applyControlInput("pilot", "arrows", {
  kind: "vector", name: "position", fractions: {x: 1, y: 1},
}, 1000)
assert.equal(diagonal.accepted, true)
assertRates(diagonal.state.changeRates, {
  x: 5 + 100 / Math.sqrt(2), y: -5 + 200 / Math.sqrt(2), opacity: 2,
}, "vector control rates are added to the uncontrolled server rate")

const additive = adapter.applyControlInput("pilot", "gamepad", {
  kind: "vector", name: "position", fractions: {x: 0.5},
}, 1000)
assert.equal(additive.accepted, true)
assertRates(additive.state.changeRates, {
  x: 5 + 150 / Math.sqrt(3.25), y: -5 + 200 / Math.sqrt(3.25), opacity: 2,
},
  "bound control fractions add before aggregate normalization and missing members contribute zero")

const partial = adapter.applyControlInput("pilot", "gamepad", {
  kind: "vector", name: "position", fractions: {x: 0.25},
}, 1000)
assertRates(partial.state.changeRates, {
  x: 5 + 125 / Math.sqrt(2.5625), y: -5 + 200 / Math.sqrt(2.5625), opacity: 2,
},
  "partial input replaces its control contribution before aggregate normalization")

const direct = adapter.applyControlInput("pilot", "opacity_slider", {
  kind: "attribute", name: "opacity", change_rate: -12.5,
}, 1000)
assertRates(direct.state.changeRates, {
  x: 5 + 125 / Math.sqrt(2.5625), y: -5 + 200 / Math.sqrt(2.5625), opacity: -10.5,
}, "attribute control rates are raw and add to the uncontrolled rate without capacity scaling")

const disabled = adapter.receiveSnapshot({
  actor: "pilot",
  sampled_at_ms: 1000,
  values: {x: 10, y: 20, opacity: 50},
  change_rates: {
    x: 5 + 125 / Math.sqrt(2.5625), y: -5 + 200 / Math.sqrt(2.5625), opacity: -10.5,
  },
  uncontrolled_change_rates: {x: 5, y: -5, opacity: 2},
  change_rate_bases: {x: 100, y: 200, opacity: 500},
  boundaries: {x: [0, 100], y: [0, 100], opacity: [0, 100]},
  vectors: {position: ["x", "y"]},
  controls: {
    arrows: {type: "keyboard", enabled: false, resume_held_keys: true,
      inputs: [{actor: "pilot", kind: "vector", name: "position"}]},
    gamepad: {type: "gamepad", enabled: true, resume_held_keys: false,
      inputs: [{actor: "pilot", kind: "vector", name: "position"}]},
    opacity_slider: {type: "range", enabled: true,
      inputs: [{actor: "pilot", kind: "attribute", name: "opacity"}]},
  },
  reconciliation: "server_authoritative",
}, {clientNowMs: 1000, serverMinusClientMs: 0})
assert.equal(disabled.accepted, true)
const refused = adapter.applyControlInput("pilot", "arrows", {
  kind: "vector", name: "position", fractions: {x: 0, y: 1},
}, 1000)
assert.equal(refused.accepted, false, "disabled controls reject new contributions")
assertRates(refused.state.changeRates, {
  x: 5 + 125 / Math.sqrt(2.5625), y: -5 + 200 / Math.sqrt(2.5625), opacity: -10.5,
},
  "disabling a control preserves existing contributions and does not mutate unrelated state")

const wrongBinding = adapter.applyControlInput("pilot", "gamepad", {
  kind: "attribute", name: "opacity", change_rate: 1,
}, 1000)
assert.equal(wrongBinding.accepted, false, "input identity must exactly match the configured tuple binding")
assert.equal(updates.length, 5, "four accepted inputs and one snapshot each publish once through the adapter renderer callback")

const hydrated = createActorAdapter()
hydrated.receiveSnapshot({
  actor: "hydrated",
  sampled_at_ms: 1000,
  values: {x: 0, y: 0},
  change_rates: {x: 55, y: -5},
  uncontrolled_change_rates: {x: 5, y: -5},
  control_inputs: {arrows: [{kind: "vector", name: "position", fractions: {x: 0.5, y: 0}}]},
  change_rate_bases: {x: 100, y: 200},
  boundaries: {},
  vectors: {position: ["x", "y"]},
  reconciliation: "server_authoritative",
  controls: {
    arrows: {type: "keyboard", enabled: false,
      inputs: [{actor: "hydrated", kind: "vector", name: "position"}]},
    gamepad: {type: "gamepad", enabled: true,
      inputs: [{actor: "hydrated", kind: "vector", name: "position"}]},
  },
}, {clientNowMs: 1000, serverMinusClientMs: 0})
const hydratedInput = hydrated.applyControlInput("hydrated", "gamepad", {
  kind: "vector", name: "position", fractions: {x: 0.25},
}, 1000)
assertRates(hydratedInput.state.changeRates, {x: 80, y: -5},
  "snapshot hydration preserves uncontrolled rates and active contributions from other controls")

for (const [index, sampleCase] of parity.vector_cases.entries()) {
  const actor = `vector-fixture-${index}`
  const controlNames = sampleCase.contributions.map((_entry, item) => `control-${item}`)
  const controls = Object.fromEntries(controlNames.map(name => [name, {
    type: "keyboard", enabled: true, resume_held_keys: true,
    inputs: [{actor, kind: "vector", name: "position"}],
  }]))
  const fixtureAdapter = createActorAdapter()
  const initialValues = Object.fromEntries(Object.keys(sampleCase.bases).map(name => [name, 0]))
  fixtureAdapter.attachActor(actor, {
    values: initialValues,
    changeRates: Object.fromEntries(Object.keys(initialValues).map(name => [name, 0])),
    changeRateBases: sampleCase.bases,
    boundaries: {},
    vectors: {position: Object.keys(sampleCase.bases)},
    controls,
    sampledAtMs: 1000,
  })
  sampleCase.contributions.forEach((contribution, item) => {
    const result = fixtureAdapter.applyControlInput(actor, controlNames[item], {
      kind: "vector", name: "position", fractions: contribution.fractions ?? contribution,
    }, 1000)
    assert.equal(result.accepted, true, sampleCase.name)
  })
  assertRates(fixtureAdapter.getState(actor, 1000).changeRates, sampleCase.expected_rates, sampleCase.name)
}

for (const [index, sampleCase] of parity.attribute_cases.entries()) {
  const actor = `attribute-fixture-${index}`
  const fixtureAdapter = createActorAdapter()
  fixtureAdapter.attachActor(actor, {
    values: {opacity: sampleCase.value},
    changeRates: {opacity: 0},
    changeRateBases: {opacity: 900},
    boundaries: {opacity: sampleCase.boundaries},
    vectors: {},
    controls: {slider: {
      type: "range", enabled: true,
      inputs: [{actor, kind: "attribute", name: "opacity"}],
    }},
    sampledAtMs: 1000,
  })
  const result = fixtureAdapter.applyControlInput(actor, "slider", {
    kind: "attribute", name: "opacity", change_rate: sampleCase.change_rate,
  }, 1000)
  assert.equal(result.accepted, true, sampleCase.name)
  assert.equal(result.state.changeRates.opacity, sampleCase.expected_change_rate, sampleCase.name)
}
