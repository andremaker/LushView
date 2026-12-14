# Actor rendering

LushView advances actor values independently of the DOM. Its browser hook renders
those values into elements marked with `data-lush-actor` and
`data-lush-bindings`. A binding maps an actor attribute to a DOM attribute or
to one axis of an A-Frame component.

Register the hook in the application's JavaScript entry point:

```js
import {createLushActorHook} from "lush_view/priv/static/assets/js/lush_actor_hook.js"

Hooks.LushActor = createLushActorHook()
```

Attach `LushView.ActorRuntime` to the LiveView and initialize actors with
`LushView.lush/2`. A component can receive an actor assign and derive binding
attributes from it:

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

The actor hook owns the displayed attributes while a course or nonzero change
rate is active. Values and bindings are unit-agnostic; the consumer chooses how
each attribute affects the rendered element. Boundaries and reconciliation are
configured on the actor and handled by the server and browser actor runtimes.
