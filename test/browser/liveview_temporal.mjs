import assert from "node:assert/strict"
import {readFile} from "node:fs/promises"
import {
  advanceHorizontalPx,
  extrapolateVectorPx,
  preserveTemporalAttributes,
  previewLinearAction,
  resolveLinearActionPreview,
  estimateServerClockOffset,
  setServerClockOffset,
} from "../../priv/static/assets/js/liveview_temporal.js"

const parityFixtures = JSON.parse(await readFile(new URL("../fixtures/temporal_vector_parity.json", import.meta.url), "utf8"))
let frameCallbacks = []
let frameId = 0
for (const fixture of parityFixtures) {
  const actual = extrapolateVectorPx(fixture.origin, fixture.velocity, fixture.elapsed_ms, fixture.maximum_ms)
  assert.equal(actual.length, fixture.expected.length, fixture.name)
  actual.forEach((coordinate, index) => {
    assert.ok(Math.abs(coordinate - fixture.expected[index]) < 1e-9, `${fixture.name}: coordinate ${index}`)
  })
}

const bounceFixtures = JSON.parse(await readFile(new URL("../fixtures/temporal_bounce_parity.json", import.meta.url), "utf8"))
for (const fixture of bounceFixtures) {
  const actual = advanceHorizontalPx(
    fixture.origin_x_px,
    fixture.velocity_x_px_per_second,
    fixture.elapsed_ms,
    fixture.minimum_x_px,
    fixture.maximum_x_px,
  )
  assert.ok(Math.abs(actual.positionPx - fixture.expected_x_px) < 1e-9, `${fixture.name}: position`)
  assert.ok(Math.abs(actual.velocityPxPerSecond - fixture.expected_velocity_x_px_per_second) < 1e-9, `${fixture.name}: velocity`)
}

{
  const test = harness()
  const target = test.element({
    cx: "350",
    cy: "150",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "phx-reconcile-mode": "client-responsive",
    "phx-reconcile-preview-limit": "1000",
    "phx-temporal-bounds": "cx:40:360 cy:150:150",
    "data-vx": "0",
    "data-vy": "0",
  })
  assert.equal(previewLinearAction(target, "wall-preview", [200, 0], 0), true)
  test.frame(100)
  assert.equal(Number(target.getAttribute("cx")), 350, "immediate action preview reflects using the same pixel math")
}

function harness() {
  globalThis.requestAnimationFrame = callback => {
    frameCallbacks.push(callback)
    return ++frameId
  }

  return {
    element(attributes) {
      return {
        isConnected: true,
        tagName: "CIRCLE",
        attributes: new Map(Object.entries(attributes)),
        getAttribute(name) {
          return this.attributes.has(name) ? this.attributes.get(name) : null
        },
        setAttribute(name, value) {
          this.attributes.set(name, String(value))
        },
        dispatchedEvents: [],
        dispatchEvent(event) {
          this.dispatchedEvents.push(event)
          return true
        },
      }
    },
    frame(time) {
      const callback = frameCallbacks.shift()
      assert.ok(callback, "expected a queued animation frame")
      callback(time)
    },
  }
}

const temporal = {
  "phx-interpolate": "cx cy",
  "phx-extrapolate": "cx cy",
  "phx-extrapolate-with": "data-velocity-x-px-per-second data-velocity-y-px-per-second",
  "phx-temporal-buffer": "80",
  "phx-temporal-max-extrapolation": "50",
}

{
  const test = harness()
  const responsive = {
    "phx-interpolate": "cx cy",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "phx-reconcile": "cx cy",
    "phx-reconcile-mode": "client-responsive",
    "phx-reconcile-duration": "350",
    "phx-reconcile-snap-window-ms": "1500",
    "phx-reconcile-preview-limit": "1500",
    "phx-temporal-buffer": "0",
    "phx-temporal-max-extrapolation": "1500",
    "phx-temporal-bounds": "cx:40:360 cy:150:150",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "responsive-orb", cx: "150", cy: "150", ...responsive})
  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "150",
    cy: "150",
    ...responsive,
    "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)

  assert.equal(previewLinearAction(target, "start-late", [180, 0], 10_000), true)
  test.frame(10_400)
  const predictedPosition = Number(target.getAttribute("cx"))
  assert.equal(predictedPosition, 222, "local movement continues while the first server sample is delayed")

  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "200",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "phx-temporal-time": "1300",
    "data-lush-action-id": "start-late",
  }), 10_400)
  test.frame(10_400)
  assert.equal(Number(target.getAttribute("cx")), predictedPosition, "matching start sample keeps presentation continuous")
  test.frame(10_500)
  assert.equal(Number(target.getAttribute("cx")), 240, "same-course sample keeps the original predicted path moving")

  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "218",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "phx-temporal-time": "1400",
    "data-lush-action-id": "start-late",
  }), 10_500)
  test.frame(10_500)
  assert.equal(Number(target.getAttribute("cx")), 240, "same-course sample does not restart the predicted course")
  test.frame(10_600)
  assert.equal(Number(target.getAttribute("cx")), 258, "continuous samples do not stall predicted motion")

  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "236",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "phx-temporal-time": "1500",
    "data-lush-action-id": "start-late",
  }), 10_600)
  test.frame(10_600)
  test.frame(10_700)
  assert.equal(Number(target.getAttribute("cx")), 276, "client follows its predicted path while divergence is below threshold")

  test.frame(11_290)
  assert.equal(Number(target.getAttribute("cx")), 337.8, "client prediction reflects at the wall with the server's pixel math")
  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "360",
    cy: "150",
    ...responsive,
    "data-vx": "-180",
    "phx-temporal-time": "2200",
    "data-lush-action-id": "start-late",
  }), 11_300)
  test.frame(11_300)
  assert.equal(target.getAttribute("cx"), "336", "same-course reversal sample does not replace the predicted path")
  test.frame(11_400)
  const positionAfterReversal = Number(target.getAttribute("cx"))
  assert.ok(positionAfterReversal < 360, "reversed server course continues back from the wall")

  assert.equal(previewLinearAction(target, "stop-late", [0, 0], 11_400), true)
  test.frame(11_450)
  const frozenPosition = Number(target.getAttribute("cx"))
  assert.equal(frozenPosition, positionAfterReversal, "stop preview freezes immediately")
  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "phx-temporal-max-extrapolation": "0",
    "phx-temporal-time": "2250",
    "data-lush-action-id": "stop-late",
  }), 11_450)
  test.frame(11_450)
  assert.equal(Number(target.getAttribute("cx")), frozenPosition, "accepted stop snapshot preserves continuity")
  test.frame(11_550)
  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "phx-temporal-max-extrapolation": "0",
    "phx-temporal-time": "2350",
    "data-lush-action-id": "stop-late",
  }), 11_550)
  test.frame(11_550)
  preserveTemporalAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "phx-temporal-max-extrapolation": "0",
    "phx-temporal-time": "2450",
    "data-lush-action-id": "stop-late",
  }), 11_650)
  test.frame(11_650)
  assert.equal(target.getAttribute("cx"), "351", "repeated stop samples finish at the original correction deadline")
}

{
  const test = harness()
  const responsive = {
    "phx-interpolate": "cx cy",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "phx-reconcile": "cx cy",
    "phx-reconcile-mode": "client-responsive",
    "phx-reconcile-snap-window-ms": "1500",
    "phx-reconcile-preview-limit": "1500",
    "phx-temporal-buffer": "0",
    "phx-temporal-max-extrapolation": "1000",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "stop-rejection", cx: "150", cy: "150", ...responsive})
  preserveTemporalAttributes(target, test.element({
    id: "stop-rejection",
    cx: "150",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-vy": "0",
    "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)
  previewLinearAction(target, "stop-rejected", [0, 0], 10_000)
  test.frame(10_050)
  assert.equal(target.getAttribute("cx"), "150", "pending stop holds the local presentation")
  assert.equal(resolveLinearActionPreview(target, "stop-rejected", false), true)
  test.frame(10_100)
  assert.equal(target.getAttribute("cx"), "168", "rejected stop resumes the prior predicted course")
  test.frame(11_050)
}

{
  const test = harness()
  const responsive = {
    "phx-interpolate": "cx cy",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "phx-reconcile": "cx cy",
    "phx-reconcile-mode": "client-responsive",
    "phx-reconcile-snap-window-ms": "1500",
    "phx-reconcile-preview-limit": "1500",
    "phx-temporal-buffer": "0",
    "phx-temporal-max-extrapolation": "1000",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "extreme-orb", cx: "150", cy: "150", ...responsive})
  preserveTemporalAttributes(target, test.element({
    id: "extreme-orb",
    cx: "150",
    cy: "150",
    ...responsive,
    "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)
  previewLinearAction(target, "extreme-request", [180, 0], 10_000)
  test.frame(10_400)
  assert.equal(target.getAttribute("cx"), "222")

  preserveTemporalAttributes(target, test.element({
    id: "extreme-orb",
    cx: "-400",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-vy": "0",
    "phx-temporal-max-extrapolation": "0",
    "phx-temporal-time": "1300",
    "data-lush-action-id": "extreme-request",
  }), 10_400)
  test.frame(10_400)
  assert.equal(target.getAttribute("cx"), "-400", "divergence beyond the configured movement window snaps")
}

{
  const test = harness()
  const target = test.element({
    cx: "10",
    cy: "20",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "data-vx": "0",
    "data-vy": "0",
  })
  assert.equal(previewLinearAction(target, "request-1", [100, -50], 100), true)
  test.frame(150)
  assert.equal(target.getAttribute("cx"), "15", "local action preview moves immediately")
  assert.equal(target.getAttribute("cy"), "17.5", "linear preview applies both pixel velocities")
  assert.equal(resolveLinearActionPreview(target, "request-1", false), true)
  assert.equal(target.getAttribute("cx"), "10", "rejection restores the prior presentation")
  assert.equal(target.getAttribute("cy"), "20", "rejection restores both coordinates")
  test.frame(200)
}

{
  const test = harness()
  const options = {
    "phx-interpolate": "cx cy",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-vx data-vy",
    "phx-reconcile": "cx cy",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "orb", cx: "0", cy: "0", ...options})
  preserveTemporalAttributes(target, test.element({
    id: "orb", cx: "0", cy: "0", ...options, "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)
  previewLinearAction(target, "action-2", [100, 0], 10_010)
  test.frame(10_060)
  const previewPosition = Number(target.getAttribute("cx"))
  assert.ok(previewPosition > 0, "accepted action preview remains visible while awaiting its snapshot")

  preserveTemporalAttributes(target, test.element({
    id: "orb", cx: "20", cy: "0", ...options, "phx-temporal-time": "1100",
  }), 10_100)
  test.frame(10_120)
  assert.ok(Number(target.getAttribute("cx")) > previewPosition, "unrelated snapshots do not end the preview")

  preserveTemporalAttributes(target, test.element({
    id: "orb",
    cx: "20",
    cy: "0",
    ...options,
    "phx-temporal-time": "1200",
    "data-lush-action-id": "action-2",
  }), 10_130)
  assert.equal(target.dispatchedEvents.at(-1).type, "lush:action:handoff")
  assert.equal(target.dispatchedEvents.at(-1).detail.id, "action-2")
  test.frame(10_130)
  const handedOffPosition = target.getAttribute("cx")
  test.frame(10_150)
  assert.equal(target.getAttribute("cx"), handedOffPosition, "matching request id hands control back to snapshots")
  test.frame(10_400)
}

{
  const test = harness()
  const from = test.element({cx: "0", cy: "0", ...temporal})
  preserveTemporalAttributes(from, test.element({
    ...temporal, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)

  const update = test.element({
    ...temporal, cx: "10", cy: "20", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1100",
  })
  preserveTemporalAttributes(from, update, 10_100)
  assert.equal(update.getAttribute("cx"), "0", "LiveView target keeps current presentation")
  test.frame(10_140)
  assert.equal(from.getAttribute("cx"), "6", "timestamp buffer interpolates at server time 1060")
  test.frame(10_180)
  assert.equal(from.getAttribute("cx"), "10", "presentation matches the server origin at sample time")
  assert.equal(from.getAttribute("cy"), "20", "both pixel coordinates match the server origin")
  test.frame(10_270)
  assert.equal(from.getAttribute("cx"), "15", "extrapolation freezes at the 50 ms cap")
  assert.equal(from.getAttribute("cy"), "30", "explicit velocity extrapolates the second coordinate")
}

{
  const test = harness()
  const correctionOptions = {
    ...temporal,
    "phx-reconcile": "cx cy",
    "phx-reconcile-duration": "200",
    "phx-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "0", cy: "0", ...correctionOptions})
  preserveTemporalAttributes(from, test.element({
    ...correctionOptions, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)

  preserveTemporalAttributes(from, test.element({
    ...correctionOptions, cx: "10", cy: "20", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1100",
  }), 10_100)
  test.frame(10_100)
  assert.equal(from.getAttribute("cx"), "0", "small correction preserves current presentation")
  test.frame(10_140)
  assert.equal(from.getAttribute("cx"), "4.4", "visual correction decays over its duration")
  test.frame(10_300)
  assert.equal(from.getAttribute("cx"), "15", "correction reaches the extrapolated course")
}

{
  const test = harness()
  const snapOptions = {
    ...temporal,
    "phx-reconcile": "cx cy",
    "phx-reconcile-snap-threshold": "10",
  }
  const from = test.element({cx: "0", cy: "0", ...snapOptions})
  preserveTemporalAttributes(from, test.element({
    ...snapOptions, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)
  preserveTemporalAttributes(from, test.element({
    ...snapOptions, cx: "100", cy: "100", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "phx-temporal-time": "1100",
  }), 10_100)
  test.frame(10_100)
  assert.equal(from.getAttribute("cx"), "20", "discrepancy over threshold snaps without smoothing")
  test.frame(10_300)
}

{
  const test = harness()
  const from = test.element({position: "0 0", "phx-interpolate": "position"})
  preserveTemporalAttributes(from, test.element({
    position: "10 20", "phx-interpolate": "position", "phx-temporal-duration": "100",
  }), 0)
  test.frame(50)
  assert.equal(from.getAttribute("position"), "5 10", "un-timestamped updates retain arrival interpolation")
  test.frame(100)
}

{
  const test = harness()
  const options = {
    "phx-interpolate": "cx cy",
    "phx-extrapolate": "cx cy",
    "phx-extrapolate-with": "data-velocity-x-px-per-second data-velocity-y-px-per-second",
    "phx-temporal-buffer": "80",
    "phx-temporal-max-extrapolation": "1500",
    "phx-temporal-bounds": "cx:40:360 cy:150:150",
    "phx-reconcile": "cx cy",
    "phx-reconcile-duration": "220",
    "phx-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "150", cy: "150", ...options})
  preserveTemporalAttributes(from, test.element({
    ...options,
    cx: "150",
    cy: "150",
    "data-velocity-x-px-per-second": "0",
    "data-velocity-y-px-per-second": "0",
    "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_000)

  preserveTemporalAttributes(from, test.element({
    ...options,
    cx: "350",
    cy: "150",
    "data-velocity-x-px-per-second": "200",
    "data-velocity-y-px-per-second": "0",
    "phx-temporal-time": "1100",
  }), 10_100)
  test.frame(10_100)
  test.frame(10_230)
  assert.equal(from.getAttribute("cx"), "360", "browser reaches the wall at the same elapsed time as the server")
  test.frame(10_260)
  assert.equal(from.getAttribute("cx"), "354", "browser continues inward after reflecting instead of freezing at the wall")
}

{
  const test = harness()
  const options = {
    "phx-interpolate": "cx",
    "phx-extrapolate": "cx",
    "phx-extrapolate-with": "data-velocity-x-px-per-second",
    "phx-temporal-buffer": "80",
    "phx-temporal-max-extrapolation": "50",
    "phx-temporal-bounds": "cx:40:360",
    "phx-reconcile": "cx",
    "phx-reconcile-duration": "200",
    "phx-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "350", ...options})
  preserveTemporalAttributes(from, test.element({
    ...options,
    cx: "350",
    "data-velocity-x-px-per-second": "200",
    "phx-temporal-time": "1000",
  }), 10_000)
  test.frame(10_130)
  assert.equal(from.getAttribute("cx"), "360", "the bounded outgoing segment reaches the right wall")

  preserveTemporalAttributes(from, test.element({
    ...options,
    cx: "360",
    "data-velocity-x-px-per-second": "-200",
    "phx-temporal-time": "1100",
  }), 10_130)
  test.frame(10_130)
  test.frame(10_155)
  assert.ok(Number(from.getAttribute("cx")) <= 360, "visual correction cannot push the circle beyond the wall")
}


{
  const offset = estimateServerClockOffset(100, 140, 1_130)
  assert.equal(offset, 1_010, "clock offset uses the ping/reply midpoint to account for transit")
  assert.equal(estimateServerClockOffset(140, 100, 1_130), null, "invalid negative RTT is rejected")
}

{
  setServerClockOffset(10_000)
  const test = harness()
  const options = {
    "phx-interpolate": "cx",
    "phx-extrapolate": "cx",
    "phx-extrapolate-with": "data-vx",
    "phx-reconcile": "cx",
    "phx-reconcile-mode": "client-responsive",
    "phx-temporal-buffer": "0",
    "phx-temporal-max-extrapolation": "1000",
    "data-vx": "100",
  }
  const target = test.element({cx: "10", ...options})
  preserveTemporalAttributes(target, test.element({
    ...options, cx: "10", "phx-temporal-time": "11000",
  }), 1_000)
  test.frame(1_000)
  assert.equal(target.getAttribute("cx"), "10", "server sample aligns to its estimated client time")
  test.frame(1_100)
  assert.equal(target.getAttribute("cx"), "20", "client projects the sample forward through transit and elapsed time")
  setServerClockOffset(null)
}

{
  const scope = {}
  setServerClockOffset(10_000, scope)
  const test = harness()
  const options = {
    "phx-interpolate": "cx",
    "phx-extrapolate": "cx",
    "phx-extrapolate-with": "data-vx",
    "phx-reconcile-mode": "client-responsive",
    "phx-temporal-buffer": "0",
    "phx-temporal-max-extrapolation": "1000",
    "data-vx": "100",
  }
  const synchronized = test.element({cx: "10", ...options})
  synchronized.parentElement = {__lushClockScope: scope, parentElement: null}
  const arrivalBased = test.element({cx: "10", ...options})
  for (const target of [synchronized, arrivalBased]) {
    preserveTemporalAttributes(target, test.element({
      ...options, cx: "10", "phx-temporal-time": "11100",
    }), 1_200)
  }
  test.frame(1_200)
  assert.equal(synchronized.getAttribute("cx"), "20", "scoped clock projects a sample through transit")
  assert.equal(arrivalBased.getAttribute("cx"), "10", "another root keeps its own arrival-time estimate")
  setServerClockOffset(null, scope)
}

console.log("LiveView temporal rendering, reflected wall prediction, and vector parity checks passed")
