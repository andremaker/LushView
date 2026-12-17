defmodule LushView.ClientResponsiveTest do
  use ExUnit.Case, async: true
  alias LushView.ActorRuntime

  defp socket(x, y) do
    config =
      LushView.Actor.validate!(
        actors: [
          pilot: [
            attributes: %{
              x: %{value: x, change_rate_base: 180, boundaries: {40, 360}},
              y: %{value: y, change_rate_base: 180, boundaries: {40, 260}}
            },
            vectors: [position: {:x, :y}],
            reconciliation: %{policy: :client_responsive, snap_window_ms: 500}
          ]
        ],
        controls: [move: [type: :keyboard, inputs: [{:pilot, :vector, :position}]]]
      )

    ActorRuntime.initialize(
      %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
      Map.put(config, :assign_keys, %{"pilot" => :pilot}),
      :lush,
      0
    )
  end

  defp report(socket, time, mapped_time, now, x, y, vx, vy) do
    serial = socket.private.lush_view.actors["pilot"].serial

    params = %{
      "actor" => "pilot",
      "serial" => serial,
      "control" => "move",
      "input" => %{
        "kind" => "vector",
        "name" => "position",
        "fractions" => %{"x" => vx / 180, "y" => vy / 180}
      },
      "sampled_at_ms" => time,
      "position_server_timestamp_ms" => mapped_time,
      "values" => %{"x" => x, "y" => y},
      "change_rates" => %{"x" => vx, "y" => vy}
    }

    assert {:halt, %{accepted: true}, socket} =
             ActorRuntime.handle_event_at("lush:actor_sample", params, socket, now)

    socket
  end

  test "a stopped client converges to its exact endpoint even inside the movement threshold" do
    # Positions taken from a recorded movement session.
    socket = socket(292.3222671349102, 168.19747059100436)
    socket = report(socket, 100, 0, 375, 314.1641775507346, 144.18887843329864, 0, 0)
    socket = ActorRuntime.advance(socket, 1_000)
    assert_in_delta socket.assigns.lush.pilot.x, 314.1641775507346, 0.000001
    assert_in_delta socket.assigns.lush.pilot.y, 144.18887843329864, 0.000001
    socket = ActorRuntime.advance(socket, 3_000)
    assert_in_delta socket.assigns.lush.pilot.x, 314.1641775507346, 0.000001
    assert_in_delta socket.assigns.lush.pilot.y, 144.18887843329864, 0.000001
  end

  test "a stop report finishes an existing pursuit after a delayed turn" do
    socket = socket(200, 100)
    socket = report(socket, 100, 0, 0, 314.1641775507346, 144.18887843329864, 180, 0)
    socket = report(socket, 400, 300, 375, 314.1641775507346, 144.18887843329864, 0, 0)
    socket = ActorRuntime.advance(socket, 2_000)
    assert_in_delta socket.assigns.lush.pilot.x, 314.1641775507346, 0.000001
    assert_in_delta socket.assigns.lush.pilot.y, 144.18887843329864, 0.000001
  end

  test "a delayed stop settles even when the states matched at the comparison time" do
    socket = socket(200, 100)
    socket = report(socket, 100, 0, 0, 200, 100, 180, 0)
    socket = report(socket, 200, 0, 100, 200, 100, 0, 0)
    assert socket.private.lush_view.actors["pilot"].last_comparison.different? == false
    socket = ActorRuntime.advance(socket, 1_000)
    assert_in_delta socket.assigns.lush.pilot.x, 200, 0.000001
    assert_in_delta socket.assigns.lush.pilot.y, 100, 0.000001
  end

  test "moving reports inside the threshold still preserve the server prediction" do
    socket = socket(292.3222671349102, 168.19747059100436)
    socket = report(socket, 100, 0, 0, 314.1641775507346, 144.18887843329864, 180, 0)
    actor = socket.private.lush_view.actors["pilot"]
    assert_in_delta actor.last_comparison.vectors.position.divergence, 32.45738, 0.0001
    assert actor.targets == %{}
  end

  test "a stop without a comparable timestamp does not invent a target" do
    socket = socket(200, 100)
    socket = report(socket, 100, -1, 375, 220, 120, 0, 0)
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.last_comparison == nil
    assert actor.targets == %{}
  end

  test "a stationary target at the current position stops an existing rate" do
    socket = socket(200, 100)

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :position},
               %{x: 1, y: 0},
               0
             )

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: 0,
                 values: %{x: 200, y: 100},
                 change_rates: %{x: 0, y: 0}
               },
               0
             )

    socket = ActorRuntime.advance(socket, 500)
    assert socket.assigns.lush.pilot.x == 200
    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == 0
  end

  test "a subpixel endpoint is reached exactly and stops ticking" do
    socket = socket(200, 100)
    socket = report(socket, 100, 0, 0, 200.0000001, 100, 0, 0)
    assert MapSet.member?(socket.private.lush_view.actor_tick_index, "pilot")
    socket = ActorRuntime.advance(socket, 100)
    assert socket.assigns.lush.pilot.x == 200.0000001
    refute MapSet.member?(socket.private.lush_view.actor_tick_index, "pilot")
  end
end
