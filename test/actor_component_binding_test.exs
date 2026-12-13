defmodule LushView.ActorComponentBindingTest.Components do
  use Phoenix.Component

  attr :x, :integer, required: true

  def circle(assigns) do
    binding_attrs = LushView.actor_bindings(assigns, %{x: "cx"})
    assigns = assign(assigns, :binding_attrs, binding_attrs)

    ~H"""
    <circle {@binding_attrs} cx={@x}></circle>
    """
  end
end

defmodule LushView.ActorComponentBindingTest do
  use ExUnit.Case, async: true

  import Phoenix.Component
  import Phoenix.LiveViewTest

  alias LushView.ActorComponentBindingTest.Components

  test "actor bindings expose only the explicit actor and named-to-DOM mapping" do
    actor = actor_assign()
    attrs = LushView.actor_bindings(actor, %{x: "cx", opacity: "opacity"})

    assert attrs["data-lush-actor"] == "circle"
    assert JSON.decode!(attrs["data-lush-bindings"]) == %{
             "x" => "cx",
             "opacity" => "opacity"
           }
  end

  test "a function component can bind its existing root without replacing its structure" do
    assigns = %{actor: actor_assign()}

    html =
      rendered_to_string(~H"""
      <Components.circle {@actor} />
      """)

    assert html =~ ~s(data-lush-actor="circle")
    assert html =~ ~s(cx="7")
    assert html =~ ~s(data-lush-bindings=)
  end

  test "same-name DOM attributes are the default when a component omits a mapping" do
    actor = actor_assign()
    attrs = LushView.actor_bindings(actor)

    assert JSON.decode!(attrs["data-lush-bindings"]) == %{"x" => "x", "opacity" => "opacity"}
  end

  defp actor_assign do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          circle: [
            attributes: %{
              x: %{value: 7},
              opacity: %{value: 0.5}
            }
          ]
        ]
      )

    socket.assigns.lush.circle
  end
end
