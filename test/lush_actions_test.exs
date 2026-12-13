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
    runtime = runtime(socket)
    assert reply.timestamp == runtime.states["circle"].timestamp
    assert runtime.owners["circle"] == "request-1"
    refute Map.has_key?(socket.assigns, :lush_action_states)
    refute Map.has_key?(socket.assigns, :lush_action_owners)
  end

  test "default action runtime stays private and does not infer x and y position assigns" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 31,
        y: 42,
        lush_action_targets: %{
          "circle" => %{position: [12, 18], velocity: [30, -5]}
        }
      }
    }

    assert {:accept, _reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "request-private", action: :linear, target: "circle"},
               socket
             )

    assert socket.assigns.x == 31
    assert socket.assigns.y == 42
    assert runtime(socket).states["circle"].position == [12, 18]
    refute Map.has_key?(socket.assigns, :lush_action_states)
  end

  test "default directional movement uses configured speed and advances private bounded position" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 300,
        y: 200,
        action_targets: %{
          "orb" => %{
            position: [90.0, 20.0],
            speed_px_per_second: 100,
            bounds: [[0.0, 100.0], [0.0, 100.0]]
          }
        }
      }
    }

    assert {:accept, reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "south", action: :linear, target: "orb", requested_velocity: [0, 1]},
               socket
             )

    assert reply.position == [90.0, 20.0]
    assert reply.velocity == [0.0, 100.0]
    socket = LushActions.advance_actions(socket, reply.timestamp + 500, false)
    assert LushActions.position(socket, "orb") == [90.0, 70.0]
    assert socket.assigns.x == 300
    assert socket.assigns.y == 200
    refute Map.has_key?(socket.assigns, :lush_action_states)
  end

  test "client-responsive positions are not overwritten by the server action tick" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        action_targets: %{
          "orb" => %{
            position: [10.0, 20.0],
            speed_px_per_second: 100,
            base_speed: 100,
            reconciliation: %{policy: :client_responsive}
          }
        }
      }
    }

    assert {:accept, _reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "move", action: :linear, target: "orb", requested_velocity: [1, 0]},
               socket
             )

    runtime = runtime(socket)
    state = Map.put(runtime.states["orb"], :position, [30.0, 20.0])
    socket = %{socket | private: put_in(socket.private, [:lush_view, :states, "orb"], state)}

    socket = %{
      socket
      | private: put_in(socket.private, [:lush_view, :positions, "orb"], [30.0, 20.0])
    }

    pursuit = %{
      position: [30.0, 20.0],
      target: [40.0, 20.0],
      target_velocity: [0.0, 0.0],
      speed: 100.0,
      updated_at: state.timestamp,
      position_assigns: nil,
      timestamp_assign: nil
    }

    socket = %{
      socket
      | private:
          Map.put(
            socket.private,
            :lush_view,
            Map.put(runtime(socket), :pursuits, %{"orb" => pursuit})
          )
    }

    socket = LushActions.advance_actions(socket, state.timestamp + 1_000, false)

    assert LushActions.position(socket, "orb") == [30.0, 20.0]
  end

  test "pursuit ticks update private position and action ticks publish the render sample" do
    initial_sample = %{position: [10.0, 20.0], updates: 2}

    action = %{
      id: "move",
      action: :linear,
      position: [10.0, 20.0],
      velocity: [100.0, 0.0],
      timestamp: 1_000,
      tick_interval_ms: 100,
      course: nil
    }

    pursuit = %{
      position: [10.0, 20.0],
      target: [30.0, 20.0],
      target_velocity: [0.0, 0.0],
      speed: 100.0,
      updated_at: 1_000,
      position_assigns: nil,
      timestamp_assign: nil
    }

    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}, lush: %{"orb" => initial_sample}},
      private: %{
        lush_view: %{
          states: %{"orb" => action},
          owners: %{"orb" => "move"},
          positions: %{"orb" => [10.0, 20.0]},
          pursuits: %{"orb" => pursuit}
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_100, false)
    assert socket.assigns.lush["orb"] == initial_sample
    [private_x, _private_y] = LushActions.position(socket, "orb")
    assert private_x > 10.0

    socket = LushActions.advance_actions(socket, 1_200, false)
    assert socket.assigns.lush["orb"].position == LushActions.position(socket, "orb")
    assert socket.assigns.lush["orb"].updates == 3
  end

  test "default target config builds and samples a repeating course" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        action_targets: %{
          "orb" => %{
            position: [150.0, 150.0],
            base_speed: 180,
            bounds: [[40.0, 360.0], [150.0, 150.0]],
            action_course: %{axis: :x, pause_ms: 350}
          }
        }
      }
    }

    assert {:accept, reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "patrol", action: :linear, target: "orb", requested_velocity: [1, 0]},
               socket
             )

    assert reply.position == [150.0, 150.0]
    assert reply.velocity == [0.0, 0.0]
    assert reply.course["repeat"]
    [endpoint_x, endpoint_y] = Enum.at(reply.course["actions"], 0)["to"]
    assert endpoint_x == 360
    assert endpoint_y == 150
    socket = LushActions.advance_actions(socket, reply.timestamp + 500, false)
    [x, y] = LushActions.position(socket, "orb")
    assert_in_delta x, 240.0, 0.1
    assert y == 150.0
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
        __changed__: %{}
      },
      private: %{
        lush_view: %{
          states: %{"circle" => action},
          owners: %{"circle" => "start-request"}
        }
      }
    }

    assert {:accept, reply, socket} =
             LushActions.default_handle_lush_action(
               %{id: "stop-request", action: :stop, target: "circle"},
               socket
             )

    assert reply.velocity == [0, 0]
    assert reply.position == [12, 18]
    assert runtime(socket).owners == %{}
    assert runtime(socket).states["circle"].id == "stop-request"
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
        sampled_at: 1_000
      },
      private: %{
        lush_view: %{
          pursuit_scheduled?: true,
          pursuits: %{
            "circle" => %{
              position: [200.0, 0.0],
              target: [100.0, 0.0],
              speed: 50.0,
              updated_at: 1_000,
              position_assigns: [:x, :y],
              timestamp_assign: :sampled_at
            }
          },
          states: %{
            "circle" => %{position: [200.0, 0.0], velocity: [0.0, 0.0], timestamp: 1_000}
          }
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)
    assert socket.assigns.x == 175.0
    assert socket.assigns.sampled_at == 1_500
    assert runtime(socket).pursuits["circle"].position == [175.0, 0.0]

    socket = LushActions.advance_position_pursuits(socket, 2_000, false)
    assert socket.assigns.x == 150.0
    assert socket.assigns.sampled_at == 2_000
    socket = LushActions.advance_position_pursuits(socket, 3_000, false)
    assert socket.assigns.x == 100.0
    assert runtime(socket).pursuits == %{}
  end

  test "unmapped pursuit positions stay private and are available through the accessor" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}, x: 7.0, y: 9.0},
      private: %{
        lush_view: %{
          pursuits: %{
            "orb" => %{
              position: [0.0, 0.0],
              target: [10.0, 0.0],
              target_velocity: [0.0, 0.0],
              speed: 20.0,
              updated_at: 1_000,
              position_assigns: nil,
              timestamp_assign: nil
            }
          },
          states: %{"orb" => %{position: [0.0, 0.0], velocity: [0.0, 0.0], timestamp: 1_000}}
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)

    assert socket.assigns.x == 7.0
    assert socket.assigns.y == 9.0
    assert LushActions.position(socket, "orb") == [10.0, 0.0]
    assert runtime(socket).positions["orb"] == [10.0, 0.0]
  end

  test "pursuit projects a moving target on each server tick" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 0.0,
        y: 0.0
      },
      private: %{
        lush_view: %{
          pursuits: %{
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
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)
    assert socket.assigns.x == 10.0
    assert runtime(socket).pursuits["circle"].target == [15.0, 0.0]
    socket = LushActions.advance_position_pursuits(socket, 2_000, false)
    assert socket.assigns.x == 20.0
    assert runtime(socket).pursuits["circle"].target == [20.0, 0.0]
    assert Map.has_key?(runtime(socket).pursuits, "circle")
  end

  test "server pursuit enforces the coordinate bounds reported by the client" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 45.0,
        y: 100.0
      },
      private: %{
        lush_view: %{
          pursuits: %{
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
          states: %{
            "circle" => %{position: [45.0, 100.0], velocity: [-100.0, 0.0], timestamp: 1_000}
          }
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)

    assert socket.assigns.x == 40.0
    assert runtime(socket).states["circle"].position == [40.0, 100.0]
    assert runtime(socket).states["circle"].velocity == [0.0, 0.0]
    assert runtime(socket).pursuits == %{}
  end

  test "server pursuit clamps upper bounds and clears outward velocity on both axes" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        x: 355.0,
        y: 250.0
      },
      private: %{
        lush_view: %{
          pursuits: %{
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
          states: %{
            "circle" => %{position: [355.0, 250.0], velocity: [100.0, 20.0], timestamp: 1_000}
          }
        }
      }
    }

    socket = LushActions.advance_position_pursuits(socket, 1_500, false)

    assert socket.assigns.x == 360.0
    assert socket.assigns.y == 260.0
    assert runtime(socket).states["circle"].position == [360.0, 260.0]
    assert runtime(socket).states["circle"].velocity == [0.0, 0.0]
    assert runtime(socket).pursuits == %{}
  end

  defp runtime(socket), do: Map.get(socket.private, :lush_view, %{})
end
