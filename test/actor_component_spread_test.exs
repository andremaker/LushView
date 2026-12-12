defmodule LushView.ActorComponentSpreadTest.Components do
  use Phoenix.Component

  attr :x, :integer, required: true

  def actor(assigns) do
    metadata = Map.fetch!(assigns, :__lush__)
    assigns = assign(assigns, :metadata_initial_x, metadata.config.attributes.x.value)

    ~H"""
    <div data-x={@x} data-initial-x={@metadata_initial_x}></div>
    """
  end
end

defmodule LushView.ActorComponentSpreadTest do
  use ExUnit.Case, async: true

  import Phoenix.Component
  import Phoenix.LiveViewTest

  alias LushView.ActorComponentSpreadTest.Components

  test "HEEx spreads actor metadata into a component without declaring the metadata attr" do
    assigns = %{actor: lush_actor()}

    html =
      rendered_to_string(~H"""
      <Components.actor {@actor} />
      """)

    assert html == ~s(<div data-x="7" data-initial-x="7"></div>)
  end

  test "explicit component attrs override matching actor map entries" do
    assigns = %{actor: lush_actor()}

    html =
      rendered_to_string(~H"""
      <Components.actor {@actor} x={12} />
      """)

    assert html == ~s(<div data-x="12" data-initial-x="7"></div>)
  end

  defp lush_actor do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          circle: [
            attributes: %{x: %{value: 7}}
          ]
        ]
      )

    socket.assigns.lush.circle
  end
end
