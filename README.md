# LushView

LushView brings smooth browser-driven animation to Phoenix LiveView.
Describe how values should animate, and LushView handles synchronization
with the backend according to the reconciliation policy you choose. Animations
can respond immediately to an action while LiveView continues to update the
underlying state.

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

## Use the actor runtime

Register the browser hook in the application JavaScript entry point:

```js
import {createLushActorHook} from "lush_view/priv/static/assets/js/lush_actor_hook.js"

Hooks.LushActor = createLushActorHook()
```

Attach the server lifecycle hook to each LiveView that uses actors. Configure
actors with `LushView.lush/2`, then render their values through an actor
component:

```elixir
defmodule MyAppWeb.SceneLive do
  use MyAppWeb, :live_view
  on_mount {LushView.ActorRuntime, []}

  def mount(_params, _session, socket) do
    {:ok, LushView.lush(socket, actors: [
      circle: [attributes: %{x: %{value: 40, change_rate_base: 180},
                            y: %{value: 80, change_rate_base: 180}},
               vectors: [position: {:x, :y}]]
    ])}
  end
end
```

A function component can receive all named actor values. `actor_bindings/2`
creates the browser binding metadata from that assign:

```heex
<.circle {@lush.circle} />
```

```elixir
import LushView, only: [actor_bindings: 2]

attr :__lush__, :map, required: true
attr :x, :number, required: true
attr :y, :number, required: true

def circle(assigns) do
  ~H"""
  <circle
    id={"actor-#{@__lush__.name}"}
    phx-hook="LushActor"
    {actor_bindings(assigns, %{x: "cx", y: "cy"})}
    cx={@x}
    cy={@y}
  />
  """
end
```

The actor runtime accepts `lush:actor_sample`, `lush:control_trigger`,
`lush:control_pointer`, and `lush:clock_ping` events. Its browser hook runs
configured courses and controls locally, reports inputs to the server, and
reconciles the actor state using its configured policy. Values and bindings are
unit-agnostic; consumers decide how each attribute affects the rendered
element. See [the actor API guide](docs/actor-api-migration.md) for control,
course, boundary, and reconciliation behavior.
