# LushView

**Smooth browser-driven animation, synchronized with Phoenix LiveView.**

LushView lets a LiveView application describe changing values for elements continuously in the browser. It handles local control, browser-side action courses, and synchronization with the server under a reconciliation policy you choose. The same model can drive position, size, opacity, color, or other values; your component decides what each value means visually.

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

LushView requires Elixir 1.19 or newer and Phoenix LiveView 0.18.12 or newer. Add it to your application's dependencies in `mix.exs`. For example, using the GitHub repository:

```elixir
defp deps do
  [
    {:lush_view, github: "andremaker/LushView"},
    {:phoenix_live_view, "~> 1.2"}
  ]
end
```

Fetch dependencies with `mix deps.get`.

## Quick start

Register the browser hook in your application's JavaScript entry point:

```js
import {createLushActorHook} from "lush_view/priv/static/assets/js/lush_actor_hook.js"

Hooks.LushActor = createLushActorHook()
```

Use `onBindingUpdate` to react when the renderer changes a bound element,
including during animation frames:

```js
Hooks.LushActor = createLushActorHook({
  onBindingUpdate({element, actor, attribute, binding, value}) {
    // Apply the value to another presentation target if needed.
  },
})
```

The callback runs synchronously after each changed binding is written. `binding`
is the DOM attribute name or the component and axis mapping. Unchanged values
do not invoke it. LiveView's `updated()` lifecycle callback remains separate.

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
               LushView.action(:x, [target: 360, milliseconds: 1_500]),
               LushView.action(:x, [target: 40, milliseconds: 1_500])
             ],
             repeat: true
           }
         ]
       ]
     )}
  end
end
```

Bind actor values to the element that renders them. A component receives the actor map as assigns, so it can use `@x` and `@y` as ordinary component values:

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

Render it with the actor assign:

```heex
<.circle {@lush.circle} />
```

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

## Learn more

- [Actor rendering](docs/animation-rendering.md) explains component bindings and browser rendering.
- [LushView API reference](https://hexdocs.pm/lush_view/LushView.html) covers the public Elixir API.
- [Phoenix LiveView documentation](https://phoenix-live-view.hexdocs.pm) covers lifecycle hooks, events, and templates.
- For the broader framework context, see [Phoenix](https://phoenix.hexdocs.pm) and [Elixir](https://elixir-lang.org/docs.html).

## Intercept control inputs

Pass `beforeInput` when creating the browser hook to inspect, change, or reject
an input before LushView applies it locally or sends it to the server:

```js
Hooks.LushActor = createLushActorHook({
  beforeInput({control, value}) {
    if (control === "movement" && menuOpen) return false
    return value
  },
})
```

The callback runs synchronously and receives the control name, `value`, `source`,
`actor`, and LiveView `root`. Return the input value to continue, a modified
value to change it, or `false` to reject it. `source` identifies the control
operation: `"input"`, `"pointer"`, or `"trigger"`; a trigger has a `null`
value and can be accepted or rejected. Pointer inputs may be batched before
they are sent to the server. Physical key and pointer tracking continues even
when an input is rejected, so rejecting a release can leave an earlier input
active until another accepted input changes it.
