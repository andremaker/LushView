# LushView

LushView brings smooth browser-driven animation to Phoenix LiveView.
Describe how values should animate, and LushView handles synchronization
with the backend according to the reconciliation policy you choose. Animations
can respond immediately to an action while LiveView continues to update the
underlying state.

## Browser framework interface

When the `LushActions` hook is loaded, LushView exposes its browser API
as `window.LushView` (also available as `globalThis.LushView`). The
interface groups capabilities under namespaces. Actor state is currently
available through `actors`, and framework notifications through `events`:

```js
const view = document.querySelector("#movement-input-live")
const actor = window.LushView.actors.get("circle", {within: view})

console.log(actor.state.values)
console.log(actor.config.boundaries)
console.log(actor.server.sample)

const unsubscribe = window.LushView.events.on("actor:update", ({root, actor}) => {
  if (root === view) console.log(actor.state.values)
})
```

`actors.get(name, {within})` scopes names to a mounted LiveView root. Omitting
`within` returns an actor only when its name is unique across mounted views.
Returned data is read-only. `actors.list({within})` reads all actors in one
view. `events.on` returns an unsubscribe function; actor updates include
accepted server samples and local control changes. A LiveView's actors are
removed from the interface when its Lush hook is destroyed.

## Action courses

An action course contains sequential `steps`. A step can be one action or a
concurrent group wrapped in `step/2`. Every action supplies exactly two factor
entries from distinct categories—amount, rate, and time—and Lush derives the
third category. Amount can be an addition or target, rate can be fixed or a
multiplier of the attribute's `change_rate_base`, and time is expressed in
milliseconds.

Import the constructors and describe a course on an actor:

```elixir
import LushView, only: [action: 2, action: 3, step: 1, step: 2]

LushView.lush(socket,
  actors: [
    circle: [
      attributes: %{
        x: %{value: 40, change_rate_base: 180, boundaries: 0..100},
        opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
      },
      initial_course: %{
        id: "patrol",
        steps: [
          action(:x, [target: 100, milliseconds: 2_000]),
          step([
            action(:x, [target: 40, base_rate: 1]),
            action(:opacity, [target: 0.5, milliseconds: 800])
          ], completion: :all)
        ],
        repeat: true
      }
    ]
  ]
)
```

At the end of the last step, `repeat: true` starts step 1 again from the
attributes' current values. Each target is resolved from its attribute's value
when that action starts. With `repeat: false`, the course holds its final
values. Use `step(actions, completion: :all | :any)` to control when the next
step begins.
When a step advances, unfinished actions in it are cancelled.
Action option `on_boundary: :clamp` keeps the timeline running at the boundary;
`:stop_action` ends that action when the boundary blocks its movement.

For a server event that replaces a course, call
`LushView.set_action_course/3`. The replacement begins at the actor's
current logical values and returns `{:ok, socket}` or `{:error, reason, socket}`:

```elixir
case LushView.set_action_course(socket, :circle, %{
       id: "return",
       steps: [action(:x, [target: 40, milliseconds: 800])],
       repeat: false
     }) do
  {:ok, socket} -> {:noreply, socket}
  {:error, reason, socket} -> {:noreply, put_flash(socket, :error, inspect(reason))}
end
```

The active course is included in actor samples and browser snapshots. The
browser executes its multi-step definition locally and presents its values
through `actor_bindings/2`, without waiting for another server sample to move
through each step.

## Renderer-independent movement API

The JavaScript runtime in `priv/static/assets/js/lush_movement.js` can be
used without a DOM or animation renderer. `createMovement(options)` creates an
independent two-axis movement timeline. Give it an initial `position`, optional
`velocity` (pixels per second), and optional per-axis `bounds` as
`[[minX, maxX], [minY, maxY]]`. `policy: "client-responsive"` enables immediate
local previews and responsive reconciliation. Options such as `baseSpeed`,
`bufferMs`, `maxExtrapolationMs`, `correctionDurationMs`, `previewLimitMs`,
`snapWindowMs`, and `snapThreshold` tune its behavior.

Feed server samples to `receive(sample, now)`. A sample contains `position`,
`velocity`, and a server monotonic `timestamp`. Use `id` to match a local
preview and `course` to set a timestamped action course. Pass `course: null`
to clear it. Calling `frame(now)` returns `{values, active}`. The `values` map holds
numeric arrays by axis name, and `active` indicates whether the timeline still needs
sampling. `sample(now)` returns copied position and velocity arrays. All `now`
arguments are client monotonic milliseconds. Server sample timestamps use the
server's monotonic clock.

```js
import {
  createMovement,
  estimateServerClockOffset,
} from "lush_view/priv/static/assets/js/lush_movement.js"

const movement = createMovement({
  position: [80, 40],
  bounds: [[0, 240], [0, 120]],
  policy: "client-responsive",
  baseSpeed: 120,
})

function onClockReply(sentAt, serverTime) {
  const receivedAt = performance.now()
  const offset = estimateServerClockOffset(sentAt, receivedAt, serverTime)
  if (offset !== null) movement.setClockOffset(offset, receivedAt)
}

movement.preview("move-1", [120, 0], performance.now())

function onServerSample(sample) {
  movement.receive(sample, performance.now())
}

// Call from your renderer's frame loop.
function draw(ctx, now) {
  const {position: [x, y]} = movement.sample(now)
  ctx.fillRect(x, y, 10, 10)
}
```

`preview(id, velocity, now, baseSpeed)` starts a local linear prediction.
`resolve(id, accepted)` clears it when the request is rejected. `setCourse(course, now)`
accepts the server's action course object or its JSON string.
`estimateServerClockOffset(sentAt, receivedAt, serverTime)` estimates the
server-minus-client clock offset from a ping midpoint, and
`extrapolateVectorPx(origin, velocity, elapsedMs, maximumMs)` is a standalone
bounded-time vector extrapolation helper. The existing DOM adapter continues
to use this same movement API for attribute rendering.

## Declarative server action targets

`LushActions` can run a target from its `:action_targets` config without a
custom `handle_lush_action/2` callback. A target with
`speed_px_per_second` treats the client vector as a direction and applies the
configured server speed. `bounds` clamps its private server position. For
client-responsive targets, also set a positive `base_speed` and reconciliation
mode. The library keeps runtime state private and provides the current position
through `LushActions.position(socket, target)`.

The hook publishes per-target render samples in the `:lush` assign by
default. A LiveView can choose another assign name by passing an option to the
hook, for example `on_mount({LushActions, [assign: :scene]})`; the target
samples are then available in `@scene["movement-circle"]`.

```elixir
action_targets = %{
  "movement-circle" => %{
    position: [150, 150],
    velocity: [0, 0],
    speed_px_per_second: 180,
    base_speed: 180,
    bounds: [[40, 360], [40, 260]],
    reconciliation: %{policy: :client_responsive}
  },
  "patrol-circle" => %{
    position: [150, 150],
    velocity: [0, 0],
    base_speed: 180,
    bounds: [[40, 360], [150, 150]],
    action_course: %{axis: :x, pause_ms: 350}
  }
}
```

An `action_course` target builds a repeating course when it receives a linear
action. `axis` selects `:x` or `:y`; its configured bounds provide the two
turning points, `base_speed` sets leg speed, and `pause_ms` sets each endpoint
pause. Samples in the render assign are keyed by target ID and contain
`position`, `velocity`, `sampled_at`, `action_id`, `action_course`, `phase`, and
`updates`.

## Keyboard vectors

`createLushKeyboardVectorsHook()` adds held-key directional input to a LiveView
that also uses the `LushActions` hook. Arrow keys are the default; set
`data-key-up`, `data-key-down`, `data-key-left`, and `data-key-right` to browser
`KeyboardEvent.code` values to customize the bindings. Set `data-key-target` and
`data-key-speed` on the hook element to choose the allowed action target and
speed. The hook sends immediate linear or stop requests through the reserved
`lush:action` event, normalizes diagonals, and releases held keys on blur or
page hide.

## Legacy 2D movement courses

`LushView.ActionCourseOld` builds the legacy server-timestamped 2D course
and samples its position and velocity deterministically at any absolute server time. A leg
uses a straight path between its current point and `to`. Set `ramp_ms` to use a
symmetric acceleration and deceleration ramp; the ramp time is part of
`duration_ms`. Omitting it gives constant speed. Pause actions hold position
with zero velocity. Repeating action courses must end at their origin, so the loop is
continuous. A nonrepeating action course holds its last point after completion.

```elixir
started_at = System.monotonic_time(:millisecond)

action_course =
  LushView.ActionCourseOld.new!(
    id: "patrol",
    started_at: started_at,
    origin: [80, 40],
    actions: [
      %{to: [180, 40], duration_ms: 1_500, ramp_ms: 300},
      %{pause_ms: 400},
      %{to: [80, 40], duration_ms: 1_500, ramp_ms: 300}
    ],
    repeat: true
  )

sampled_at = System.monotonic_time(:millisecond)
json = JSON.encode!(LushView.ActionCourseOld.to_json_map(action_course))
sample = LushView.ActionCourseOld.sample(action_course, sampled_at)
```

Assign `json`, `sample`, and `sampled_at` in the LiveView, then place the JSON
and sampled initial state on the element animated by the browser runtime. Put
`LushActions` on a parent element, and use `lush-extrapolate` to name the
SVG attributes that follow the sampled position:

```heex
<div id="patrol-scene" phx-hook="LushActions">
  <svg viewBox="0 0 260 80">
    <circle
      id="patrol"
      r="8"
      data-lush-action-course={@json}
      data-lush-timestamp={@sampled_at}
      lush-extrapolate="cx cy"
      cx={Enum.at(@sample.position, 0)}
      cy={Enum.at(@sample.position, 1)}
    />
  </svg>
</div>
```

The wire format uses `id`, absolute monotonic `started_at`, `origin: [x, y]`,
and ordered actions. Each action is either `{to: [x, y], duration_ms, ramp_ms?}`
or `{pause_ms}`. The `repeat` flag defaults to `true`.
`ActionCourseOld.sample/2` returns
`%{position: [x, y], velocity: [vx, vy], completed?: boolean()}` with velocity
in pixels per second. Times and durations use milliseconds. Keep
`started_at` and browser timestamps in the same server clock domain.
