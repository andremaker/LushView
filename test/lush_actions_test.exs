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

  test "client position projection uses the measured transit interval" do
    assert LushView.Reconciliation.project_position([10, 20], [100, -50], 40) == [14.0, 18.0]
  end

  test "client position projection leaves a stop endpoint unchanged" do
    assert LushView.Reconciliation.project_position([12, 18], [0, 0], 500) == [12.0, 18.0]
  end

  test "server pursuit ticks advance mapped assigns at ordinary speed backward and stop at the target" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 200.0,
        y: 0.0,
        sampled_at: 1_000,
        lush_position_pursuit_scheduled?: true,
        lush_position_pursuits: %{
          "circle" => %{
            position: [200.0, 0.0],
            target: [100.0, 0.0],
            speed: 50.0,
            updated_at: 1_000,
            position_assigns: [:x, :y],
            timestamp_assign: :sampled_at
          }
        },
        lush_action_states: %{
          "circle" => %{position: [200.0, 0.0], velocity: [0.0, 0.0], timestamp: 1_000}
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)
    assert socket.assigns.x == 175.0
    assert socket.assigns.sampled_at == 1_500
    assert socket.assigns.lush_position_pursuits["circle"].position == [175.0, 0.0]

    socket = LushActions.advance_position_pursuits(socket, 2_000, false)
    assert socket.assigns.x == 150.0
    assert socket.assigns.sampled_at == 2_000
    socket = LushActions.advance_position_pursuits(socket, 3_000, false)
    assert socket.assigns.x == 100.0
    assert socket.assigns.lush_position_pursuits == %{}
  end

  test "pursuit projects a moving target on each server tick" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 0.0,
        y: 0.0,
        lush_position_pursuits: %{
          "circle" => %{
            position: [0.0, 0.0],
            target: [10.0, 0.0],
            target_velocity: [10.0, 0.0],
            speed: 20.0,
            updated_at: 1_000,
            position_assigns: [:x, :y],
            timestamp_assign: nil
          }
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)
    assert socket.assigns.x == 10.0
    assert socket.assigns.lush_position_pursuits["circle"].target == [15.0, 0.0]
    socket = LushActions.advance_position_pursuits(socket, 2_000, false)
    assert socket.assigns.x == 20.0
    assert socket.assigns.lush_position_pursuits["circle"].target == [20.0, 0.0]
    assert Map.has_key?(socket.assigns.lush_position_pursuits, "circle")
  end

  test "server pursuit enforces the coordinate bounds reported by the client" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 45.0,
        y: 100.0,
        lush_position_pursuits: %{
          "circle" => %{
            position: [45.0, 100.0],
            target: [39.0, 100.0],
            target_velocity: [-100.0, 0.0],
            bounds: [[40.0, 360.0], [40.0, 260.0]],
            speed: 100.0,
            updated_at: 1_000,
            position_assigns: [:x, :y],
            timestamp_assign: nil
          }
        },
        lush_action_states: %{
          "circle" => %{position: [45.0, 100.0], velocity: [-100.0, 0.0], timestamp: 1_000}
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)

    assert socket.assigns.x == 40.0
    assert socket.assigns.lush_action_states["circle"].position == [40.0, 100.0]
    assert socket.assigns.lush_action_states["circle"].velocity == [0.0, 0.0]
    assert socket.assigns.lush_position_pursuits == %{}
  end

  test "server pursuit clamps upper bounds and clears outward velocity on both axes" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 355.0,
        y: 250.0,
        lush_position_pursuits: %{
          "circle" => %{
            position: [355.0, 250.0],
            target: [365.0, 270.0],
            target_velocity: [100.0, 20.0],
            bounds: [[40.0, 360.0], [40.0, 260.0]],
            speed: 100.0,
            updated_at: 1_000,
            position_assigns: [:x, :y],
            timestamp_assign: nil
          }
        },
        lush_action_states: %{
          "circle" => %{position: [355.0, 250.0], velocity: [100.0, 20.0], timestamp: 1_000}
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)

    assert socket.assigns.x == 360.0
    assert socket.assigns.y == 260.0
    assert socket.assigns.lush_action_states["circle"].position == [360.0, 260.0]
    assert socket.assigns.lush_action_states["circle"].velocity == [0.0, 0.0]
    assert socket.assigns.lush_position_pursuits == %{}
  end
end
