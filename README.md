# LushView

**Declarative, latency-aware state synchronization for Phoenix LiveView.**

LushView extends LiveView with a distributed runtime for continuously evolving state. Instead of repeatedly transmitting changing values, applications can declare how those values evolve over time, allowing the server and browser to execute the same behavioral model independently.

LushView handles local prediction, extrapolation, action sequences, input processing and configurable state reconciliation, without requiring developers to maintain separate simulation logic on the frontend and backend.

Its renderer-independent architecture supports native HTML, SVG, 3D scenes and custom rendering engines while preserving LiveView as the application development model.

The goal is to bring the responsiveness and synchronization techniques of multiplayer game engines to general-purpose server-driven web applications.

## ⚠️ WARNING: Experimental development phase

LushView is currently in an experimental development phase. Its architecture, implementation, and public API are actively evolving and subject to significant changes.

The documentation serves primarily as a reference for the intended design and developer experience. Some examples and described features may not yet reflect the current implementation.

Production use is not recommended at this stage.

## What you can build

- Responsive movement and other continuous changes without waiting for a server render on every frame.
- Actors controlled by keyboard, pointer, buttons, or application-defined inputs.
- Multi-step action courses, including concurrent actions within a step.
- Boundary-aware values and reconciliation policies for deciding how browser and server state converge.
- Reusable components that consume an actor's values directly from LiveView assigns.

## Add LushView to a Phoenix application

LushView requires Elixir 1.19 or newer and Phoenix LiveView 0.18.12 or newer. Add it to your application's dependencies in `mix.exs`:

```elixir
defp deps do
  [
    {:lush_view, "~> 0.1.0"},
    {:phoenix_live_view, "~> 1.2"}
  ]
end
```

Fetch dependencies with `mix deps.get`.

## Runtime actor lifecycle

Actor instance IDs are strings. Existing atom IDs in static declarations and
public calls are accepted and normalized without creating atoms. Static atom
assign keys remain available for existing templates.

After calling `LushView.lush/2` or `lush/3`, create and destroy individual
actors on the socket.

```elixir
{:ok, socket} =
  LushView.create_actor(socket, "npc/42",
    attributes: %{x: %{value: 10}, y: %{value: 20}}
  )

{:ok, socket} = LushView.destroy_actor(socket, "npc/42")
```

Both return `{:error, reason, socket}` when the ID already exists or is
unknown. Creation requires an initialized LushView assign. Dynamic actors use
string keys in that assign, such as `@lush["npc/42"].x`. Destruction releases
the actor's course and control contributions while preserving other actors and
shared controls. Reusing an ID creates a new actor instance. Stale samples and
old template bindings cannot affect the replacement.

Lifecycle operations do not mark the actor assign as changed. The application
chooses when to update its own visibility assigns and render or remove elements
through LiveView. A template can consume the actor through `~L` after creation.
If an element remains visible after its actor is destroyed, guard any later
reads of that actor in the template. An unrelated LiveView update can render the
template again, and the actor is no longer present in the assign. The application
can render a fallback element or hide it through its own visibility state.

```elixir
~L"""
<%= for id <- @visible_actor_ids do %>
  <circle id={"actor-#{id}"} cx={@lush[id].x} cy={@lush[id].y} />
<% end %>
"""
```

The browser adapter exposes matching logical operations through
`createActor(id, config, {nowMs})` and `removeActor(id, serial)`. These operations
only affect the browser runtime. They do not create or remove elements.

LushView assigns each instance an internal serial. Server and browser allocations
use independent counters and separate origin namespaces. A random runtime
session also separates identities across restarts. Applications should use
`~L` or the binding helpers to pass actor assigns to the framework. For an
explicit composition referring to another actor, pass its assigns as
`{:actor, other_actor_assigns, :attribute}`. A name alone cannot identify the
instance of another actor safely.

Server creation events and ordinary snapshots are distinct. Only a creation
event can introduce a server actor, and updates, removals, controls and replies
must match the current instance. The browser rejects conflicting creations with
a warning and leaves the existing actor unchanged. It also discards duplicate
and stale creation events. A rejected creation cannot be revived by a later
ordinary snapshot.

Browser-side creation is supported. For server-authoritative actors, request
creation or destruction from the server and wait for confirmation. Speculative
lifecycle operations can conflict with bindings, controls, courses and other
actors. LushView rejects identity conflicts and does not reconcile them.

The LiveView connection must deliver initialization and creation events in
order. Initialization resets browser actors and invalidates outstanding replies
from the previous runtime. A reconnect starts a new server session. Lifecycle
operations inside action courses remain outside the current implementation.

## Quick start

Register the browser hook in your application's JavaScript entry point:

```js
import {createLushActorHook} from "lush_view/priv/static/assets/js/lush_actor_hook.js"

Hooks.LushActor = createLushActorHook({})
```

Use `beforeUpdate` to intercept a renderer update before it writes a value.
Return `false` if the callback handles the write; otherwise Lush applies it.
Use `onUpdate` to observe a completed default write. Both receive
`{element, actor, attribute, binding, value}` and run for animation frames.
The existing `onBindingUpdate` callback remains supported as an alias for
observing completed default writes. Unchanged values do not invoke callbacks.
These callbacks are separate from LiveView's `updated()` lifecycle callback.

`beforeClientCorrection` and `afterClientCorrection` run immediately before and
after Lush applies a client-side threshold correction. Both receive the actor,
the `effect` (`"snap"` or `"correction"`), changed `attributes`, and the `before` and
`after` states, along with the resolved `threshold`, `elapsedMs` (estimated age
of the server sample when applied), `vectorActions`, and source `serverSample`.
Return `false` from `beforeClientCorrection` to defer that correction for the
current snapshot; later snapshots are still reconciled under the configured
policy. A deferred snap is reported as `"deferred"` in `vectorActions`, and
`afterClientCorrection` is not called for it.

### Temporal reconciliation

Lush compares logical values at the server sample time, mapped into the browser
clock using the clock offset. The server uses the report's
`position_server_timestamp_ms` to sample its own history. An age estimate alone
cannot establish a comparison time. Without a clock mapping or retained history,
the comparison is unavailable and no threshold correction is made.

For server-side `:client_responsive` actors, a valid stopped-vector report
also sets an exact endpoint. The server pursues it at the configured rates
even when the historical difference is within the movement threshold.

The runtimes retain up to five seconds of logical checkpoints, also bounded by
checkpoint count. Historical sampling uses the existing course simulator and
never rewinds the live actor. A correction is applied at the current time using
the sample's rates or course progression. Rendering offsets do not participate
in comparison. Client-authoritative reports are accepted independently of
prediction disagreement, subject to report validation.

The comparison's top-level fields describe divergence at the sample time.
`present` contains a second comparison between the projected remote state and
the current local logical state. Both are available to the reconciliation
policy. Responsive and furthest-progress policies correct only when both
historical and present divergence exceed the threshold. This avoids correcting
a discrepancy that has already converged or was within tolerance at sample time. A server-side stopped-vector report still settles at the
exact endpoint. Browser projections respect any configured prediction horizon.

For a client-authoritative actor, the initial server snapshot establishes the
actor. Subsequent server state and course snapshots are ignored, regardless of
clock synchronization. Local controls and courses own its state thereafter.
Control definitions can still be updated through the separate controls event.

The browser's receive result exposes the comparison separately from vector
actions. Its `historicalValues` contains the local logical values at the
mapped server sample time, or `null` when history is unavailable. The same
values are exposed as `actor.server.historicalValues` in public actor updates.
An unavailable comparison yields `"uncompared"` vector actions.
Duplicate samples and samples older than the last compared sample cannot
trigger corrections. The latest received sample may be newer than the latest
successfully compared sample.

### Correction mode

An actor can smooth incoming server corrections independently of its
reconciliation policy. Set `correction` on the actor declaration.

```elixir
remote_player: [
  attributes: %{x: %{value: 0}, z: %{value: 0}},
  reconciliation: :server_authoritative,
  correction: %{mode: :smooth, time_constant_ms: 100}
]
```

The default is `:snap`. `correction: :smooth` uses a 100 ms time
constant. In correction mode, each server update changes the logical target
immediately while the rendered position converges over time. After one time
constant, about 63% of the remaining difference has been covered. Subsequent
updates continue from the current rendered position. Client reports use the
logical state and retain the reconciliation policy's existing reporting behavior.
Visual smoothing does not change server authority.

The correction callbacks use `effect: "correction"` for these updates. Returning
`false` from `beforeClientCorrection` defers the update as with a snap.

### Bounded extrapolation

An actor can predict from the server's reported `change_rates` for a limited
time. Enable it independently of correction and reconciliation.

```elixir
remote_player: [
  attributes: %{x: %{value: 0}, z: %{value: 0}},
  reconciliation: :server_authoritative,
  correction: :smooth,
  extrapolation: %{max_ms: 100}
]
```

For snapshots without an action course, LushView advances each value by its
reported rate in units per second. Prediction stops after `max_ms` from the
sample time. When a server clock estimate is unavailable, the limit starts on
first receipt of that sample. Duplicate samples do not extend the limit.
Boundaries still apply. A new sample replaces the prediction and correction
mode can smooth the visible transition. Client reports retain the logical
state and the configured reconciliation behavior.

An action course takes precedence while present. LushView continues to run its
steps and holds normally, and does not add a second velocity projection to
that course. Removing the course can resume bounded prediction from the next
sample's rates. Without `extrapolation`, existing behavior is unchanged.

Interpolation and prediction have different tradeoffs. See the
[Photon explanation](https://doc.photonengine.com/bolt/current/in-depth/interpolation-vs-extrapolation)
for background on buffering known samples and predicting from velocity.

Attach the actor runtime to a LiveView and declare an actor. This example moves `x` between two pixel positions in a repeating action course:

```elixir
defmodule MyAppWeb.SceneLive do
  use MyAppWeb, :live_view

  on_mount {LushView.ActorRuntime, :default}

  def mount(_params, _session, socket) do
    {:ok,
     LushView.lush(socket,
       actors: [
         circle: [
           attributes: %{
             x: %{value: 40, change_rate_base: 180, boundaries: 40..360},
             y: %{value: 120, boundaries: 120..120}
           },
           vectors: [position: {:x, :y}],
           reconciliation: %{policy: :client_responsive, snap_window_ms: 500},
           initial_course: %{
             id: "across-and-back",
             steps: [
               LushView.Actor.attr_move(:x, target(360), milliseconds(1_500)),
               LushView.Actor.attr_move(:x, target(40), milliseconds(1_500))
             ],
             repeat: true
           }
         ]
       ]
     )}
  end
end
```

### Automatic HEEx bindings

Automatic actor binding inference through the `~L` sigil is experimental; its
stability and compatibility are not yet confirmed. If you prefer to declare
bindings explicitly, use `actor_bindings/2` or `composed_bindings/2` as shown
below. These helpers remain available alongside `~L`.

The `actor_bindings/2` helper declares direct attribute bindings. A component
receives the actor map as assigns, so it can use `@x` and `@y` as ordinary
component values:

```elixir
import LushView, only: [actor_bindings: 2]

attr :__lush__, :map, required: true
attr :x, :number, required: true
attr :y, :number, required: true

def circle(assigns) do
  ~H"""
  <circle
    id={"actor-#{@__lush__.name}"}
    {actor_bindings(assigns, %{x: "cx", y: "cy"})}
    cx={@x}
    cy={@y}
  />
  """
end
```

Render it with the actor assign:

```heex
<div id="actor-region" phx-hook="LushActor">
  <.circle {@lush.circle} />
</div>
```

Use `composed_bindings/2` when several values produce one complete DOM attribute. Actor references, literal strings, and LiveView values can be mixed in order:

```elixir
import LushView, only: [composed_bindings: 2]

def player(assigns) do
  bindings =
    composed_bindings(assigns, %{
      position: [{:actor, :x}, " ", {:value, assigns.eye_height}, " ", {:actor, :z}]
    })

  assigns = assign(assigns, :position_bindings, bindings)

  ~H"""
  <a-entity
    {@position_bindings}
    position={"#{@x} #{@eye_height} #{@z}"}
  />
  """
end
```

Lush records each actor dependency and recomposes the entire target attribute when one changes. `{:value, value}` carries a LiveView value in the composition metadata; a new LiveView patch refreshes that value while actor values continue to animate locally. Composition parts are static references and literals; this form has no conditional branches.

The browser updates the bound visual values between server samples. LiveView remains the application interface for server events and assigns; LushView applies the actor's configured reconciliation policy when the two sides report different values.

## Browser framework interface

When the `LushActor` browser hook is loaded, LushView exposes its browser API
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
concurrent group wrapped in `step/2`.

Factor constructors are available from `LushView.Actor`. Import them to
declare transitions with positional factors.

```elixir
import LushView.Actor, only: [attr_move: 3, target: 1, milliseconds: 1]

attr_move(:opacity, target(0), milliseconds(500))
```

The optional fourth argument contains transition options.
 Every action supplies exactly two factor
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

## Learn more

- [Actor rendering](docs/animation-rendering.md) explains component bindings and browser rendering.
- [LushView API reference](https://hexdocs.pm/lush_view/LushView.html) covers the public Elixir API.
- [Phoenix LiveView documentation](https://phoenix-live-view.hexdocs.pm) covers lifecycle hooks, events, and templates.
- For the broader framework context, see [Phoenix](https://phoenix.hexdocs.pm) and [Elixir](https://elixir-lang.org/docs.html).

## Intercept control inputs

Pass `beforeLogicalInput` when creating the browser hook to inspect, change, or
reject a logical input before LushView applies it locally. Accepted logical
input changes are also reported to the server:

```js
Hooks.LushActor = createLushActorHook({
  beforeLogicalInput({control, logicalInput}) {
    if (control === "movement" && menuOpen) return false
    return logicalInput
  },
})
```

The callback runs synchronously and receives `control`, `logicalInput`,
`source`, `phase`, `actor`, and LiveView `root`. Return the logical input to
continue, a modified logical input to change it, or `false` to reject it.
`source` identifies the logical-input, pointer, or trigger operation; a trigger
has a `null` logical input. `phase` is `"change"` for an update and `"frame"`
when Lush reapplies the latest nonzero logical input from its animation-frame
loop. Frame callbacks update local actor state. If interception changes the
logical input from the last value reported to LiveView, Lush queues the new
value for its next scheduled client update; unchanged values are not resent on
each frame.
Logical inputs remain active until replaced, usually by a zero vector or zero
rate. Physical keyboard and mouse events update that logical-input state;
pointer coordinates may be batched before they are sent to the server.

For application-specific physical input mappings, pass `mapPhysicalInput`.
Lush listens for key, mouse-button, click, and mouse-move events and calls the mapper
with `physicalInput`, `root`, and snapshots of `heldKeys` and
`heldMouseButtons`. Return `null` to ignore the event, or one command (or an
array of commands) with `control`, `actor`, and `logicalInput`. Lush dispatches
each returned command through the same logical-input pipeline:

```js
createLushActorHook({
  mapPhysicalInput({physicalInput, root, heldMouseButtons}) {
    if (physicalInput.kind !== "pointer_move" || !heldMouseButtons.includes("right")) return null
    return {
      control: "camera_yaw",
      actor: "camera",
      logicalInput: {kind: "attribute", name: "yaw", delta: physicalInput.movementX * 0.12},
    }
  },
})
```

The callback must be synchronous. `physicalInput` includes `kind`, `phase`,
button/key fields where relevant, `movementX`, `movementY`, `buttons`, `target`,
and the original DOM `event`.
