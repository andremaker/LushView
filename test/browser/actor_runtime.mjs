import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {advanceAttributes} from "../../priv/static/assets/js/lush_actor_runtime.js"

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
