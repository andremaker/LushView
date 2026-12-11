defmodule LushView.LushActionsTest do
  use ExUnit.Case, async: true

  alias LushView.LushActions

  test "default linear action uses configured target state, not client velocity" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        lush_action_targets: %{
          "circle" => %{position: [12, 18], velocity: [30, -5]}
        }
      }
    }

    request = %{
      id: "request-1",
      action: :linear,
      target: "circle",
      requested_velocity: [9_000, 9_000]
    }

    assert {:accept, reply, socket} =
             LushActions.default_handle_lush_action(request, socket)

    assert reply.target == "circle"
    assert reply.position == [12, 18]
    assert reply.velocity == [30, -5]
    assert reply.timestamp == socket.assigns.lush_action_states["circle"].timestamp
    assert socket.assigns.lush_action_owners["circle"] == "request-1"
  end

  test "default linear action rejects targets absent from the server mapping" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}, lush_action_targets: %{}}}

    assert {:reject, "target_unavailable", ^socket} =
             LushActions.default_handle_lush_action(
               %{id: "request-2", action: :linear, target: "unconfigured"},
               socket
             )
  end

  test "default stop action clears the server owner and zeros velocity" do
    action = %{
      id: "start-request",
      action: :linear,
      target: "circle",
      position: [12, 18],
      velocity: [30, -5],
      timestamp: 10
    }

    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        lush_action_states: %{"circle" => action},
        lush_action_owners: %{"circle" => "start-request"}
      }
    }

    assert {:accept, reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "stop-request", action: :stop, target: "circle"},
               socket
             )

    assert reply.velocity == [0, 0]
    assert reply.position == [12, 18]
    assert socket.assigns.lush_action_owners == %{}
    assert socket.assigns.lush_action_states["circle"].id == "stop-request"
  end
end
