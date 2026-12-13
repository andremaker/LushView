import assert from "node:assert/strict"
import {mock} from "node:test"
import {readFile} from "node:fs/promises"
import {
  extrapolateVectorPx,
  logicalBounds,
  logicalMotion,
  preserveAnimationAttributes,
  previewLinearAction,
  resolveLinearActionPreview,
  registerActionCourse,
  estimateServerClockOffset,
  setServerClockOffset,
} from "../../priv/static/assets/js/lush_renderer.js"

const parityFixtures = JSON.parse(await readFile(new URL("../fixtures/motion_vector_parity.json", import.meta.url), "utf8"))
const actionCourseFixtures = JSON.parse(await readFile(new URL("../fixtures/action_course_parity.json", import.meta.url), "utf8"))
let frameCallbacks = []
let frameId = 0
for (const fixture of parityFixtures) {
  const target = harness().element({
    cx: String(fixture.origin[0]), cy: String(fixture.origin[1]),
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile-preview-limit": String(fixture.maximum_ms),
  })
  assert.ok(previewLinearAction(target, fixture.name, fixture.velocity, 0))
  assert.deepEqual(logicalMotion(target, fixture.elapsed_ms).position, fixture.expected, fixture.name)
  resolveLinearActionPreview(target, fixture.name, false)

  const actual = extrapolateVectorPx(fixture.origin, fixture.velocity, fixture.elapsed_ms, fixture.maximum_ms)
  assert.equal(actual.length, fixture.expected.length, fixture.name)
  actual.forEach((coordinate, index) => {
    assert.ok(Math.abs(coordinate - fixture.expected[index]) < 1e-9, `${fixture.name}: coordinate ${index}`)
  })
}

{
  const test = harness()
  const target = test.element({
    cx: "350",
    cy: "150",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile-policy": "client-responsive",
    "lush-reconcile-preview-limit": "1000",
    "lush-bounds": "cx:40:360 cy:150:150",
    "data-vx": "0",
    "data-vy": "0",
  })
  assert.equal(previewLinearAction(target, "wall-preview", [200, 0], 0), true)
  test.frame(100)
  assert.equal(Number(target.getAttribute("cx")), 360, "immediate action preview clamps to the declared limit")
  assert.deepEqual(logicalMotion(target, 100), {
    position: [360, 150],
    velocity: [0, 0],
  }, "logical boundary report stops the velocity at the limit")
  assert.deepEqual(logicalBounds(target), [[40, 360], [150, 150]])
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

const animation = {
  "lush-interpolate": "cx cy",
  "lush-extrapolate": "cx cy",
  "lush-extrapolate-with": "data-velocity-x-px-per-second data-velocity-y-px-per-second",
  "lush-buffer": "80",
  "lush-max-extrapolation": "50",
}

{
  const test = harness()
  const attrs = {...animation, cx: "10", cy: "0", "lush-duration": "100"}
  const target = test.element(attrs)
  preserveAnimationAttributes(target, test.element({...attrs, cx: "30"}), 0)
  target.setAttribute("cx", "900")
  assert.equal(logicalMotion(target, 50).position[0], 20)
  preserveAnimationAttributes(target, test.element({...attrs, cx: "50"}), 50)
  test.frame(100)
  assert.equal(target.getAttribute("cx"), "35", "retargeting uses the logical interpolated position")
  test.frame(150)
  assert.equal(logicalMotion(target, 200).position[0], 50)
}

{
  const test = harness()
  const responsive = {
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile": "cx cy",
    "lush-reconcile-policy": "client-responsive",
    "lush-reconcile-duration": "350",
    "lush-reconcile-snap-window-ms": "1500",
    "lush-reconcile-preview-limit": "1500",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1500",
    "lush-bounds": "cx:40:360 cy:150:150",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "responsive-orb", cx: "150", cy: "150", ...responsive})
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "150",
    cy: "150",
    ...responsive,
    "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)

  assert.equal(previewLinearAction(target, "start-late", [180, 0], 10_000), true)
  test.frame(10_400)
  const predictedPosition = Number(target.getAttribute("cx"))
  assert.equal(predictedPosition, 222, "local movement continues while the first server sample is delayed")

  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "200",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-lush-timestamp": "1300",
    "data-lush-action-id": "start-late",
  }), 10_400)
  test.frame(10_400)
  assert.equal(Number(target.getAttribute("cx")), predictedPosition, "matching start sample keeps presentation continuous")
  test.frame(10_500)
  assert.equal(Number(target.getAttribute("cx")), 240, "same-course sample keeps the original predicted path moving")

  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "218",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-lush-timestamp": "1400",
    "data-lush-action-id": "start-late",
  }), 10_500)
  test.frame(10_500)
  assert.equal(Number(target.getAttribute("cx")), 240, "same-course sample does not restart the predicted course")
  test.frame(10_600)
  assert.equal(Number(target.getAttribute("cx")), 258, "continuous samples do not stall predicted motion")

  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "236",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-lush-timestamp": "1500",
    "data-lush-action-id": "start-late",
  }), 10_600)
  test.frame(10_600)
  test.frame(10_700)
  assert.equal(Number(target.getAttribute("cx")), 276, "client follows its predicted path while divergence is below threshold")

  test.frame(11_290)
  assert.equal(Number(target.getAttribute("cx")), 360, "client prediction clamps to the declared limit")
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "360",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-lush-timestamp": "2200",
    "data-lush-action-id": "start-late",
  }), 11_300)
  test.frame(11_300)
  assert.equal(target.getAttribute("cx"), "360", "bounded sample keeps position at the limit")
  test.frame(11_400)
  const positionAtLimit = Number(target.getAttribute("cx"))
  assert.equal(positionAtLimit, 360, "the client remains clamped until an authoritative new direction arrives")

  assert.equal(previewLinearAction(target, "stop-late", [0, 0], 11_400), true)
  test.frame(11_450)
  const frozenPosition = Number(target.getAttribute("cx"))
  assert.equal(frozenPosition, positionAtLimit, "stop preview freezes immediately")
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "lush-max-extrapolation": "0",
    "data-lush-timestamp": "2250",
    "data-lush-action-id": "start-late",
  }), 11_450)
  test.frame(11_450)
  assert.equal(Number(target.getAttribute("cx")), frozenPosition, "accepted stop snapshot preserves continuity")
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "lush-max-extrapolation": "0",
    "data-lush-timestamp": "2350",
    "data-lush-action-id": "stop-late",
  }), 11_550)
  test.frame(11_550)
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    cx: "351",
    cy: "150",
    ...responsive,
    "data-vx": "0",
    "lush-max-extrapolation": "0",
    "data-lush-timestamp": "2450",
    "data-lush-action-id": "stop-late",
  }), 11_650)
  test.frame(11_650)
  assert.equal(Number(target.getAttribute("cx")), frozenPosition, "stop samples inside tolerance preserve the release position")
  preserveAnimationAttributes(target, test.element({
    id: "responsive-orb",
    ...responsive,
    cx: "300",
    cy: "150",
    "data-vx": "180",
    "lush-reconcile-snap-threshold": "20",
    "lush-max-extrapolation": "100",
    "data-lush-timestamp": "2550",
  }), 11_750)
  test.frame(11_750)
  assert.equal(target.getAttribute("cx"), "300", "an over-threshold sample can correct the held position")
  test.frame(11_800)
  assert.equal(target.getAttribute("cx"), "300", "a position correction does not restart motion")
}

{
  const test = harness()
  const responsive = {
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile": "cx cy",
    "lush-reconcile-policy": "client-responsive",
    "lush-reconcile-snap-window-ms": "1500",
    "lush-reconcile-preview-limit": "1500",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1000",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "stop-rejection", cx: "150", cy: "150", ...responsive})
  preserveAnimationAttributes(target, test.element({
    id: "stop-rejection",
    cx: "150",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-vy": "0",
    "data-lush-timestamp": "1000",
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
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile": "cx cy",
    "lush-reconcile-policy": "client-responsive",
    "lush-reconcile-snap-window-ms": "1500",
    "lush-reconcile-preview-limit": "1500",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1000",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "extreme-orb", cx: "150", cy: "150", ...responsive})
  preserveAnimationAttributes(target, test.element({
    id: "extreme-orb",
    cx: "150",
    cy: "150",
    ...responsive,
    "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)
  previewLinearAction(target, "extreme-request", [180, 0], 10_000)
  test.frame(10_400)
  assert.equal(target.getAttribute("cx"), "222")

  preserveAnimationAttributes(target, test.element({
    id: "extreme-orb",
    cx: "-400",
    cy: "150",
    ...responsive,
    "data-vx": "180",
    "data-vy": "0",
    "lush-max-extrapolation": "0",
    "data-lush-timestamp": "1300",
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
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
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
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile": "cx cy",
    "data-vx": "0",
    "data-vy": "0",
  }
  const target = test.element({id: "orb", cx: "0", cy: "0", ...options})
  preserveAnimationAttributes(target, test.element({
    id: "orb", cx: "0", cy: "0", ...options, "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)
  previewLinearAction(target, "action-2", [100, 0], 10_010)
  test.frame(10_060)
  const previewPosition = Number(target.getAttribute("cx"))
  assert.ok(previewPosition > 0, "accepted action preview remains visible while awaiting its snapshot")

  preserveAnimationAttributes(target, test.element({
    id: "orb", cx: "20", cy: "0", ...options, "data-lush-timestamp": "1100",
  }), 10_100)
  test.frame(10_120)
  assert.ok(Number(target.getAttribute("cx")) > previewPosition, "unrelated snapshots do not end the preview")

  preserveAnimationAttributes(target, test.element({
    id: "orb",
    cx: "20",
    cy: "0",
    ...options,
    "data-lush-timestamp": "1200",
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
  const from = test.element({cx: "0", cy: "0", ...animation})
  preserveAnimationAttributes(from, test.element({
    ...animation, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)

  const update = test.element({
    ...animation, cx: "10", cy: "20", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1100",
  })
  preserveAnimationAttributes(from, update, 10_100)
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
    ...animation,
    "lush-reconcile": "cx cy",
    "lush-reconcile-duration": "200",
    "lush-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "0", cy: "0", ...correctionOptions})
  preserveAnimationAttributes(from, test.element({
    ...correctionOptions, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)

  preserveAnimationAttributes(from, test.element({
    ...correctionOptions, cx: "10", cy: "20", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1100",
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
    ...animation,
    "lush-reconcile": "cx cy",
    "lush-reconcile-snap-threshold": "10",
  }
  const from = test.element({cx: "0", cy: "0", ...snapOptions})
  preserveAnimationAttributes(from, test.element({
    ...snapOptions, cx: "0", cy: "0", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)
  preserveAnimationAttributes(from, test.element({
    ...snapOptions, cx: "100", cy: "100", "data-velocity-x-px-per-second": "100", "data-velocity-y-px-per-second": "200", "data-lush-timestamp": "1100",
  }), 10_100)
  test.frame(10_100)
  assert.equal(from.getAttribute("cx"), "20", "discrepancy over threshold snaps without smoothing")
  test.frame(10_300)
}

{
  const test = harness()
  const from = test.element({position: "0 0", "lush-interpolate": "position"})
  preserveAnimationAttributes(from, test.element({
    position: "10 20", "lush-interpolate": "position", "lush-duration": "100",
  }), 0)
  test.frame(50)
  assert.equal(from.getAttribute("position"), "5 10", "un-timestamped updates retain arrival interpolation")
  test.frame(100)
}

{
  const test = harness()
  const options = {
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-velocity-x-px-per-second data-velocity-y-px-per-second",
    "lush-buffer": "80",
    "lush-max-extrapolation": "1500",
    "lush-bounds": "cx:40:360 cy:150:150",
    "lush-reconcile": "cx cy",
    "lush-reconcile-duration": "220",
    "lush-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "150", cy: "150", ...options})
  preserveAnimationAttributes(from, test.element({
    ...options,
    cx: "150",
    cy: "150",
    "data-velocity-x-px-per-second": "0",
    "data-velocity-y-px-per-second": "0",
    "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)

  preserveAnimationAttributes(from, test.element({
    ...options,
    cx: "350",
    cy: "150",
    "data-velocity-x-px-per-second": "200",
    "data-velocity-y-px-per-second": "0",
    "data-lush-timestamp": "1100",
  }), 10_100)
  test.frame(10_100)
  test.frame(10_230)
  assert.equal(from.getAttribute("cx"), "360", "browser clamps the outgoing prediction to the limit")
  test.frame(10_260)
  assert.equal(from.getAttribute("cx"), "360", "generic bounded prediction stays at the limit")
}

{
  const test = harness()
  const options = {
    "lush-interpolate": "cx",
    "lush-extrapolate": "cx",
    "lush-extrapolate-with": "data-velocity-x-px-per-second",
    "lush-buffer": "80",
    "lush-max-extrapolation": "50",
    "lush-bounds": "cx:40:360",
    "lush-reconcile": "cx",
    "lush-reconcile-duration": "200",
    "lush-reconcile-snap-threshold": "30",
  }
  const from = test.element({cx: "350", ...options})
  preserveAnimationAttributes(from, test.element({
    ...options,
    cx: "350",
    "data-velocity-x-px-per-second": "200",
    "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_130)
  assert.equal(from.getAttribute("cx"), "360", "the bounded outgoing segment reaches the right wall")

  preserveAnimationAttributes(from, test.element({
    ...options,
    cx: "360",
    "data-velocity-x-px-per-second": "-200",
    "data-lush-timestamp": "1100",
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
    "lush-interpolate": "cx",
    "lush-extrapolate": "cx",
    "lush-extrapolate-with": "data-vx",
    "lush-reconcile": "cx",
    "lush-reconcile-policy": "client-responsive",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1000",
    "data-vx": "100",
  }
  const target = test.element({cx: "10", ...options})
  preserveAnimationAttributes(target, test.element({
    ...options, cx: "10", "data-lush-timestamp": "11000",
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
    "lush-interpolate": "cx",
    "lush-extrapolate": "cx",
    "lush-extrapolate-with": "data-vx",
    "lush-reconcile-policy": "client-responsive",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1000",
    "data-vx": "100",
  }
  const synchronized = test.element({cx: "10", ...options})
  synchronized.parentElement = {__lushClockScope: scope, parentElement: null}
  const arrivalBased = test.element({cx: "10", ...options})
  for (const target of [synchronized, arrivalBased]) {
    preserveAnimationAttributes(target, test.element({
      ...options, cx: "10", "data-lush-timestamp": "11100",
    }), 1_200)
  }
  test.frame(1_200)
  assert.equal(synchronized.getAttribute("cx"), "20", "scoped clock projects a sample through transit")
  assert.equal(arrivalBased.getAttribute("cx"), "10", "another root keeps its own arrival-time estimate")
  setServerClockOffset(null, scope)
}

// At handoff the local preview leads the server by 250 ms, or 45 px.
for (const [windowMs, expectedX] of [[500, 213], [250, 213], [200, 168], [0, 168]]) {
  const test = harness()
  const attrs = {
    ...animation, cx: "150", cy: "150", "lush-buffer": "0",
    "lush-reconcile": "cx cy", "lush-reconcile-policy": "client-responsive",
    "lush-base-speed": "180", "lush-reconcile-snap-window-ms": String(windowMs),
  }
  const element = test.element(attrs)
  const course = {
    id: "cycle", raw: "cycle", attributes: ["cx", "cy"], origin: [150, 150],
    startedAt: 1250, durationMs: 2350, repeat: true,
    actions: [
      {from: [150, 150], to: [330, 150], durationMs: 1000, rampMs: 0},
      {at: [330, 150], pauseMs: 350},
      {from: [330, 150], to: [150, 150], durationMs: 1000, rampMs: 0},
    ],
  }
  const clock = mock.method(performance, "now", () => 1350)
  try {
    assert.ok(previewLinearAction(element, course.id, [180, 0], 1000))
    test.frame(1350)
    assert.equal(Number(element.getAttribute("cx")), 213)
    const patch = test.element({
      ...attrs, "data-lush-action-id": course.id, "data-lush-action-course": course.raw,
      "data-lush-timestamp": "1250", "data-velocity-x-px-per-second": "180",
      "data-velocity-y-px-per-second": "0",
    })
    preserveAnimationAttributes(element, patch, 1350)
    registerActionCourse(element, course, 0)
    test.frame(1350)
    assert.equal(Number(element.getAttribute("cx")), expectedX, `handoff with ${windowMs} ms window`)
    assert.equal(logicalMotion(element, 1350).position[0], expectedX)
    clock.mock.mockImplementation(() => 2450)
    registerActionCourse(element, course, 0)
    test.frame(2450)
    assert.equal(Number(element.getAttribute("cx")), expectedX === 213 ? 312 : 330)
  } finally {
    clock.mock.restore()
    registerActionCourse(element, null)
  }
}

function renderHeldPreview(inputBaseSpeed, windowMs = 200, serverX = 134) {
  const test = harness()
  const options = {
    "lush-interpolate": "cx cy",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
    "lush-reconcile": "cx cy",
    "lush-reconcile-policy": "client-responsive",
    "lush-reconcile-snap-window-ms": String(windowMs),
    "lush-reconcile-preview-limit": "1000",
    "lush-buffer": "0",
    "lush-max-extrapolation": "1000",
    "data-vx": "100",
    "data-vy": "0",
  }
  const target = test.element({cx: "150", cy: "150", ...options})
  preserveAnimationAttributes(target, test.element({
    cx: "150", cy: "150", ...options, "data-lush-timestamp": "1000",
  }), 10_000)
  test.frame(10_000)
  assert.equal(previewLinearAction(target, "held-input", [180, 0], 10_000, inputBaseSpeed), true)
  test.frame(10_000)
  preserveAnimationAttributes(target, test.element({
    cx: String(serverX), cy: "150", ...options, "data-lush-timestamp": "1050",
  }), 10_050)
  test.frame(10_050)
  return Number(target.getAttribute("cx"))
}

assert.equal(renderHeldPreview(180, 0, 154), 154,
  "a zero window snaps even a 5 px gap while the key is still held")
assert.equal(renderHeldPreview(180), 159,
  "held keyboard input uses its configured base speed for the snap window before acknowledgement")
assert.equal(renderHeldPreview(undefined), 134,
  "without keyboard base speed the lower sampled speed determines the snap threshold")

for (const fixture of actionCourseFixtures) {
  const test = harness()
  const element = test.element({cx: String(fixture.action_course.origin[0]), cy: String(fixture.action_course.origin[1]), "lush-extrapolate": "cx cy"})
  let position = fixture.action_course.origin
  const actions = fixture.action_course.actions.map(action => {
    if (action.to) {
      const leg = {
        from: position,
        to: action.to,
        durationMs: action.duration_ms,
        rampMs: action.ramp_ms ?? 0,
      }
      position = action.to
      return leg
    }
    return {at: position, pauseMs: action.pause_ms}
  })
  const durationMs = fixture.action_course.actions.reduce((total, action) => total + (action.duration_ms ?? action.pause_ms), 0)
  assert.equal(registerActionCourse(element, {
    id: fixture.action_course.id,
    raw: JSON.stringify(fixture.action_course),
    startedAt: fixture.action_course.started_at,
    origin: fixture.action_course.origin,
    endpoint: position,
    repeat: fixture.action_course.repeat,
    actions,
    durationMs,
    attributes: ["cx", "cy"],
  }, 0), true)

  for (const sample of fixture.samples) {
    const motion = logicalMotion(element, sample.at)
    motion.position.forEach((coordinate, index) => {
      assert.ok(Math.abs(coordinate - sample.position[index]) < 1e-9, `${fixture.name} position at ${sample.at}`)
    })
    motion.velocity.forEach((coordinate, index) => {
      assert.ok(Math.abs(coordinate - sample.velocity[index]) < 1e-9, `${fixture.name} velocity at ${sample.at}`)
    })
    test.frame(sample.at)
    element.getAttribute("cx")
    ;["cx", "cy"].forEach((attribute, index) => {
      assert.ok(Math.abs(Number(element.getAttribute(attribute)) - sample.position[index]) < 1e-4,
        `${fixture.name} rendered ${attribute} at ${sample.at}`)
    })
  }
  registerActionCourse(element, null)
}

{
  const test = harness()
  const element = test.element({
    cx: "0",
    cy: "0",
    "lush-extrapolate": "cx cy",
    "lush-extrapolate-with": "data-vx data-vy",
  })
  registerActionCourse(element, {
    id: "removable-course",
    raw: "removable-course",
    startedAt: 1000,
    origin: [0, 0],
    endpoint: [0, 0],
    repeat: true,
    durationMs: 1000,
    attributes: ["cx", "cy"],
    actions: [{from: [0, 0], to: [100, 0], durationMs: 1000, rampMs: 0}],
  }, 0)
  assert.equal(previewLinearAction(element, "course-stop", [0, 0], 1100), true)
  test.frame(1120)
  assert.equal(element.getAttribute("cx"), "10", "stop preview freezes course position immediately")
  assert.deepEqual(logicalMotion(element, 1200), {position: [10, 0], velocity: [0, 0]},
    "logical position also reports the local stop preview")
  assert.equal(resolveLinearActionPreview(element, "course-stop", false), true)
  test.frame(1200)
  assert.equal(element.getAttribute("cx"), "20", "rejecting stop resumes the course from its absolute timeline")

  assert.equal(previewLinearAction(element, "course-stop-accepted", [0, 0], 1200), true)
  registerActionCourse(element, null)
  test.frame(1300)
  assert.equal(element.getAttribute("cx"), "20", "removing a course transfers the pair to its pending stop preview")
}

console.log("LiveView animation rendering, bounded extrapolation, and vector parity checks passed")
