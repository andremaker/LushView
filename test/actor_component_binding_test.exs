defmodule LushView.ActorComponentBindingTest.Components do
  use Phoenix.Component

  attr(:x, :integer, required: true)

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

  test "actor bindings can target one A-Frame component axis" do
    attrs =
      LushView.actor_bindings(actor_assign(), %{
        x: %{component: "position", axis: :x}
      })

    assert JSON.decode!(attrs["data-lush-bindings"]) == %{
             "x" => %{"component" => "position", "axis" => "x"}
           }
  end

  test "composed bindings describe literals, actor attributes, and LiveView values" do
    actor = actor_assign()
    serial = actor.__lush__.serial

    attrs =
      LushView.composed_bindings(actor, %{
        position: [{:actor, :x}, " ", {:value, 1.65}, " ", {:actor, :circle, :x}]
      })

    assert attrs["data-lush-actor"] == "circle"

    assert JSON.decode!(attrs["data-lush-compositions"]) == %{
             "position" => [
               %{"actor" => "circle", "attribute" => "x", "serial" => serial},
               " ",
               %{"value" => 1.65},
               " ",
               %{"actor" => "circle", "attribute" => "x", "serial" => serial}
             ]
           }
  end

  test "compositions accept another actor's assigns without exposing its serial" do
    actor = actor_assign()
    other = actor_assign(:camera)

    attrs =
      LushView.composed_bindings(actor, %{
        position: [{:actor, :x}, " ", {:actor, other, :opacity}]
      })

    assert JSON.decode!(attrs["data-lush-compositions"])["position"] == [
             %{"actor" => "circle", "attribute" => "x", "serial" => actor.__lush__.serial},
             " ",
             %{"actor" => "camera", "attribute" => "opacity", "serial" => other.__lush__.serial}
           ]

    assert_raise ArgumentError, ~r/unknown actor binding attribute/, fn ->
      LushView.composed_bindings(actor, %{position: [{:actor, other, :missing}]})
    end
  end

  test "composed bindings require an actor dependency and unique normalized targets" do
    assert_raise ArgumentError,
                 "composition for title must reference at least one actor attribute",
                 fn ->
                   LushView.composed_bindings(actor_assign(), %{title: [{:value, "Pilot"}]})
                 end

    assert_raise ArgumentError, "composed DOM attributes must be unique", fn ->
      LushView.composed_bindings(actor_assign(), %{
        "position" => [{:actor, :x}],
        position: [{:actor, :x}]
      })
    end
  end

  test "a function component can bind its existing root without replacing its structure" do
    assigns = %{actor: actor_assign()}
    binding_attrs = LushView.actor_bindings(assigns.actor, %{x: "cx"})

    html =
      rendered_to_string(~H"""
      <Components.circle {@actor} />
      """)

    assert html =~ ~s(data-lush-actor="circle")
    assert html =~ ~s(cx="7")
    assert html =~ ~s(data-lush-bindings=)
    assert JSON.decode!(binding_attrs["data-lush-bindings"]) == %{"x" => "cx"}
  end

  test "same-name DOM attributes are the default when a component omits a mapping" do
    actor = actor_assign()
    attrs = LushView.actor_bindings(actor)

    assert JSON.decode!(attrs["data-lush-bindings"]) == %{"x" => "x", "opacity" => "opacity"}
  end

  test "mapping aliases cannot bind one actor attribute more than once" do
    assert_raise ArgumentError,
                 "actor binding mapping contains duplicate actor attributes",
                 fn ->
                   LushView.actor_bindings(actor_assign(), %{"x" => "data-x", x: "cx"})
                 end
  end

  test "mappings reject undeclared actor attributes and duplicate DOM attributes" do
    actor = actor_assign()

    assert_raise ArgumentError, "unknown actor binding attribute :missing", fn ->
      LushView.actor_bindings(actor, %{missing: "cx"})
    end

    assert_raise ArgumentError, "actor binding DOM attributes must be unique", fn ->
      LushView.actor_bindings(actor, %{x: "cx", opacity: "cx"})
    end
  end

  defp actor_assign, do: actor_assign(:circle)

  defp actor_assign(name) do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          {name,
           [
             attributes: %{
               x: %{value: 7},
               opacity: %{value: 0.5}
             }
           ]}
        ]
      )

    Map.fetch!(socket.assigns.lush, name)
  end
end
