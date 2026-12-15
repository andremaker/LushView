defmodule LushView.BindingInferenceTest.Components do
  use Phoenix.Component
  import Phoenix.LiveView.Helpers, except: [sigil_L: 2], warn: false
  import LushView, only: [sigil_L: 2]

  def direct(assigns), do: ~L"<circle cx={@lush.player.x} cy={@lush.player.y} />"

  def interpolation(assigns) do
    ~L"""
    <a-entity position={"#{@offset} #{@lush.player.x} #{@lush.player.y}"} />
    """
  end

  def position_composition(assigns) do
    ~L"""
    <a-entity position={"#{@lush.circle.x} #{@lush.circle.y}"} />
    """
  end

  def mixed_actor_composition(assigns) do
    ~L"""
    <a-entity position={"#{@offset} #{@lush.player.x} #{@lush.enemy.y}"} />
    """
  end

  def ordinary(assigns), do: ~L"<circle cx={@x} />"
  def derived(assigns), do: ~L"<circle cx={@lush.player.x * 2} />"

  def multi_actor(assigns), do: ~L"<circle cx={@lush.player.x} cy={@lush.enemy.y} />"

  def rotation(assigns), do: ~L"<a-entity rotation={@lush.player.rotation} />"

  def spread(assigns), do: ~L"<circle {@lush.player} />"

  def ordinary_spread(assigns), do: ~L"<circle {@rest} />"

  def explicit(assigns), do: ~L"<circle cx={@lush.player.x} data-lush-compositions={@manual} />"

  def named(assigns), do: ~L"<input name={@lush.player.x} />"

  def conditional(assigns) do
    ~L"""
    <%= if @visible do %>
      <circle cx={@lush.player.x} />
    <% else %>
      <rect width={@lush.player.x} />
    <% end %>
    """
  end

  attr :horizontal, :any, required: true
  attr :vertical, :any, required: true
  attr :__lush_bindings__, :map, default: %{}
  def intermediate(assigns), do: ~L"<circle cx={@horizontal} cy={@vertical} />"

  def through_component(assigns) do
    ~L"<.intermediate horizontal={@lush.player.x} vertical={@lush.player.y} />"
  end

  slot :item do
    attr :value, :any
    attr :__lush_bindings__, :map
  end
  def wrapper(assigns), do: ~L"<%= for item <- @item do %><%= render_slot(item) %><% end %>"

  def through_slot(assigns) do
    ~L"""
    <.wrapper>
      <:item value={@lush.player.x}>
        <circle cx={@lush.player.x} />
      </:item>
    </.wrapper>
    """
  end
end

defmodule LushView.BindingInferenceTest do
  use ExUnit.Case, async: true
  alias LushView.BindingInference, as: Inference
  alias LushView.BindingInferenceTest.Components

  defp actor(name, x, y) do
    %{x: x, y: y, __lush__: %{name: name, config: %{attributes: %{x: %{}, y: %{}}}}}
  end

  defp assigns do
    %{lush: %{player: actor(:player, 10, 20), enemy: actor(:enemy, 30, 40)}, offset: 5, visible: true, __changed__: nil}
  end

  defp render(component, assigns) do
    component.(assigns) |> Phoenix.HTML.Safe.to_iodata() |> IO.iodata_to_binary()
  end

  defp compositions(html) do
    Regex.scan(~r/data-lush-compositions="([^"]*)"/, html)
    |> Enum.map(fn [_, json] ->
      json |> String.replace("&quot;", "\"") |> String.replace("&amp;", "&") |> JSON.decode!()
    end)
  end

  test "describes direct actor paths and leaves arithmetic for LiveView" do
    assert {:actor_path, :lush, :player, :x, _} = Inference.describe(quote(do: @lush.player.x))
    assert :unsupported = Inference.describe(quote(do: @lush.player.x * 2))
  end

  test "binds direct actor assign paths" do
    html = render(&Components.direct/1, assigns())
    assert html =~ ~s(cx="10")
    assert html =~ ~s(cy="20")
    refute html =~ "data-lush-actor="
    assert compositions(html) == [%{"cx" => [%{"actor" => "player", "attribute" => "x"}], "cy" => [%{"actor" => "player", "attribute" => "y"}]}]
  end

  test "infers a rotation DOM binding directly from HEEx without a separate mapping" do
    player = actor(:player, 10, 20) |> Map.put(:rotation, 45)
    player = put_in(player, [:__lush__, :config, :attributes, :rotation], %{})
    html = render(&Components.rotation/1, put_in(assigns(), [:lush, :player], player))

    assert html =~ ~s(rotation="45")
    assert compositions(html) == [
             %{"rotation" => [%{"actor" => "player", "attribute" => "rotation"}]}
           ]
  end

  test "preserves ordinary interpolation values and actor references" do
    html = render(&Components.interpolation/1, assigns())
    assert html =~ ~s(position="5 10 20")
    assert compositions(html) == [%{"position" => [%{"value" => "5"}, " ", %{"actor" => "player", "attribute" => "x"}, " ", %{"actor" => "player", "attribute" => "y"}]}]
  end

  test "recomputes mixed composition metadata when a LiveView assign changes" do
    first = render(&Components.interpolation/1, assigns())
    patched = render(&Components.interpolation/1, Map.put(assigns(), :offset, 7))

    assert first =~ ~s(position="5 10 20")
    assert patched =~ ~s(position="7 10 20")
    assert hd(compositions(first))["position"] == [
             %{"value" => "5"},
             " ",
             %{"actor" => "player", "attribute" => "x"},
             " ",
             %{"actor" => "player", "attribute" => "y"}
           ]
    assert hd(compositions(patched))["position"] == [
             %{"value" => "7"},
             " ",
             %{"actor" => "player", "attribute" => "x"},
             " ",
             %{"actor" => "player", "attribute" => "y"}
           ]
  end

  test "composes two actor values into one position attribute" do
    circle = actor(:circle, 10, 20)
    html = render(&Components.position_composition/1, %{lush: %{circle: circle}, __changed__: nil})

    assert html =~ ~s(position="10 20")
    assert compositions(html) == [
             %{
               "position" => [
                 %{"actor" => "circle", "attribute" => "x"},
                 " ",
                 %{"actor" => "circle", "attribute" => "y"}
               ]
             }
           ]
  end

  test "composes a LiveView assign and references from multiple actors" do
    html = render(&Components.mixed_actor_composition/1, assigns())

    assert html =~ ~s(position="5 10 40")
    assert compositions(html) == [
             %{
               "position" => [
                 %{"value" => "5"},
                 " ",
                 %{"actor" => "player", "attribute" => "x"},
                 " ",
                 %{"actor" => "enemy", "attribute" => "y"}
               ]
             }
           ]
  end

  test "propagates actor provenance through a component that uses L" do
    html = render(&Components.through_component/1, assigns())
    assert html =~ ~s(cx="10")
    assert html =~ ~s(cy="20")
    assert compositions(html) == [
             %{
               "cx" => [%{"actor" => "player", "attribute" => "x"}],
               "cy" => [%{"actor" => "player", "attribute" => "y"}]
             }
           ]
  end

  test "ordinary assigns and unsupported expressions do not create bindings" do
    assert compositions(render(&Components.ordinary/1, %{x: 12, __changed__: nil})) == []
    html = render(&Components.derived/1, assigns())
    assert html =~ ~s(cx="20")
    assert compositions(html) == []
  end

  test "allows the name attribute as an inferred target" do
    assert compositions(render(&Components.named/1, assigns())) == [
             %{"name" => [%{"actor" => "player", "attribute" => "x"}]}
           ]
  end

  test "keeps references to multiple actors on one element" do
    assert compositions(render(&Components.multi_actor/1, assigns())) == [
             %{
               "cx" => [%{"actor" => "player", "attribute" => "x"}],
               "cy" => [%{"actor" => "enemy", "attribute" => "y"}]
             }
           ]
  end

  test "infers same-name bindings from a spread actor assign" do
    html = render(&Components.spread/1, assigns())
    assert html =~ ~s(x="10")
    assert html =~ ~s(y="20")
    assert compositions(html) == [
             %{
               "x" => [%{"actor" => "player", "attribute" => "x"}],
               "y" => [%{"actor" => "player", "attribute" => "y"}]
             }
           ]
  end

  test "ordinary map spreads keep their values without actor bindings" do
    html = render(&Components.ordinary_spread/1, %{
      rest: %{cx: 10, cy: 20, class: "ordinary"},
      __changed__: nil
    })

    assert html =~ ~s(cx="10")
    assert html =~ ~s(cy="20")
    assert html =~ ~s(class="ordinary")
    assert compositions(html) == []
  end

  test "explicit composition metadata takes precedence over inference" do
    manual = JSON.encode!(%{"cx" => [%{"value" => "manual"}]})
    html = render(&Components.explicit/1, Map.put(assigns(), :manual, manual))
    assert html =~ ~s(cx="10")
    assert compositions(html) == [%{"cx" => [%{"value" => "manual"}]}]
  end

  test "carries actor provenance through slot attributes" do
    html = render(&Components.through_slot/1, assigns())
    assert html =~ ~s(cx="10")
    assert compositions(html) == [%{"cx" => [%{"actor" => "player", "attribute" => "x"}]}]
  end

  test "transforms tags inside conditional blocks" do
    assert compositions(render(&Components.conditional/1, assigns())) == [
             %{"cx" => [%{"actor" => "player", "attribute" => "x"}]}
           ]

    assert compositions(render(&Components.conditional/1, Map.put(assigns(), :visible, false))) == [
             %{"width" => [%{"actor" => "player", "attribute" => "x"}]}
           ]
  end
end
