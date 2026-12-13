defmodule LushView.ActorRuntimeTest do
  use ExUnit.Case, async: true

  alias LushView.ActorRuntime
  alias LushView.LushActions

  test "named scalar samples match the shared browser fixture" do
    fixture =
      "test/fixtures/attribute_runtime_parity.json"
      |> File.read!()
      |> JSON.decode!()

    for sample <- fixture["cases"] do
      result =
        ActorRuntime.advance_values(
          sample["initial_values"],
          sample["change_rates"],
          sample["boundaries"],
          sample["elapsed_ms"]
        )

      assert result.values == sample["expected_values"], sample["name"]
      assert result.change_rates == sample["expected_change_rates"], sample["name"]
    end
  end

  test "lush initializes private named actor state and advancement projects values" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        lush: %{existing_target: %{position: [4, 5]}}
      },
      private: %{lush_view: %{states: %{"old-target" => %{position: [1, 2]}}}}
    }

    socket =
      LushView.lush(
        socket,
        [
          actors: [
            pilot: [
              attributes: %{
                energy: %{
                  value: 10,
                  change_rate: -2,
                  change_rate_base: 4,
                  boundaries: {0, 20}
                },
                heading: %{value: 90.0, change_rate: 30.0},
                visible: %{value: 1, change_rate: 0, boundaries: {0, 1}}
              }
            ],
            drone: [attributes: %{altitude: %{value: 5, change_rate: 3, boundaries: {0, 10}}}]
          ]
        ]
      )

    runtime = socket.private.lush_view
    assert runtime.states["old-target"].position == [1, 2]
    assert runtime.actors.pilot.attributes.energy.value == 10
    assert runtime.actors.pilot.attributes.energy.change_rate == -2
    assert runtime.actors.pilot.attributes.energy.change_rate_base == 4
    assert runtime.actors.pilot.attributes.heading.value == 90.0
    assert runtime.actors.drone.attributes.altitude.value == 5

    sampled_at = runtime.actors.pilot.attributes.energy.sampled_at
    socket = ActorRuntime.advance(socket, sampled_at + 1_000)

    assert socket.assigns.lush.pilot.energy == 8
    assert socket.assigns.lush.pilot.heading == 120.0
    assert socket.assigns.lush.pilot.visible == 1
    assert socket.assigns.lush.drone.altitude == 8
    assert socket.private.lush_view.actors.pilot.attributes.energy.value == 8
    assert socket.private.lush_view.actors.pilot.attributes.energy.change_rate == -2
    assert socket.private.lush_view.actors.pilot.attributes.energy.change_rate_base == 4
    assert socket.assigns.lush.existing_target.position == [4, 5]
    assert Map.has_key?(socket.assigns.__changed__, :lush)
    assert socket.assigns.lush.pilot.__lush__.sample.values.energy == 8
    assert socket.assigns.lush.pilot.__lush__.sample.change_rates.energy == -2
  end

  test "reconciliation projects client values by server sample age and clamps their rates" do
    socket = actor_socket(%{x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}}})

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: 800,
                 position_age_ms: 0,
                 values: %{x: 99},
                 change_rates: %{x: 40}
               },
               1_000
             )

    state = socket.private.lush_view.actors.pilot
    assert state.last_client_sampled_at == 100
    assert state.targets.x == 100
    assert state.target_change_rates.x == 0
  end

  test "server pursues stationary client targets from either side at base capacity" do
    socket = actor_socket(%{x: %{value: 50, change_rate_base: 20, boundaries: {0, 100}}})

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 100, values: %{x: 10}, change_rates: %{x: 0}},
               1_000
             )

    socket = ActorRuntime.advance(socket, 2_000)
    assert socket.assigns.lush.pilot.x == 30
    assert socket.private.lush_view.actors.pilot.attributes.x.change_rate == -20

    socket = actor_socket(%{x: %{value: 0, change_rate_base: 10}})

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 100, values: %{x: 20}, change_rates: %{x: 0}},
               1_000
             )

    socket = ActorRuntime.advance(socket, 4_000)
    assert socket.assigns.lush.pilot.x == 20
    assert socket.private.lush_view.actors.pilot.attributes.x.change_rate == 0
  end

  test "vector pursuit uses normalized direction and per-attribute base capacities without overshoot" do
    socket =
      actor_socket(%{
        x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}},
        y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
      }, vectors: [direction: [:x, :y]])

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 100, values: %{x: 100, y: 100}, change_rates: %{x: 0, y: 0}},
               1_000
             )

    socket = ActorRuntime.advance(socket, 2_000)
    assert_in_delta socket.assigns.lush.pilot.x, 14.1421356, 0.0001
    assert_in_delta socket.assigns.lush.pilot.y, 7.0710678, 0.0001
    assert socket.assigns.lush.pilot.x <= 100
    assert socket.assigns.lush.pilot.y <= 100
  end

  test "stale client samples are rejected without changing the socket" do
    socket = actor_socket(%{x: %{value: 0, change_rate_base: 10}})
    newer = %{sampled_at_ms: 200, values: %{x: 10}, change_rates: %{x: 0}}

    assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, newer, 1_000)
    assert {:error, :stale_sample, ^socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 150, values: %{x: 20}, change_rates: %{x: 0}},
               1_100
             )
  end

  test "reconciliation reports shared vector members explicitly" do
    socket =
      actor_socket(
        %{
          x: %{value: 0, change_rate_base: 10},
          y: %{value: 0, change_rate_base: 10}
        },
        vectors: [first: [:x, :y], second: [:x]]
      )

    assert {:error, {:overlapping_vectors, :x}, ^socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 100, values: %{x: 10, y: 10}, change_rates: %{}},
               1_000
             )
  end

  test "library event hook accepts only configured actors and schedules bounded actor ticks" do
    socket = actor_socket(%{x: %{value: 0, change_rate_base: 10}})
    socket = %{socket | private: Map.put(socket.private, :lifecycle, %Phoenix.LiveView.Lifecycle{})}
    socket = ActorRuntime.attach(socket, tick_interval_ms: 250)

    assert {:halt, %{accepted: true, actor: "pilot"}, socket} =
             ActorRuntime.handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "pilot",
                 "sampled_at_ms" => 100,
                 "values" => %{"x" => 10},
                 "change_rates" => %{"x" => 0},
                 "position_age_ms" => 0
               },
               socket,
               1_000
             )

    assert socket.private.lush_view.actor_tick_scheduled?
    assert Process.read_timer(socket.private.lush_view.actor_tick_timer)
    Process.cancel_timer(socket.private.lush_view.actor_tick_timer)

    assert {:halt, %{accepted: false}, ^socket} =
             ActorRuntime.handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "not-configured",
                 "sampled_at_ms" => 200,
                 "values" => %{"x" => 10},
                 "change_rates" => %{"x" => 0}
               },
               socket,
               1_100
             )
  end

  test "LushActions on_mount attaches actor event and timer hooks automatically" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}, action_targets: %{}},
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    assert {:cont, socket} = LushActions.on_mount(:default, %{}, %{}, socket)
    lifecycle = socket.private.lifecycle

    assert Enum.any?(lifecycle.handle_event, &(&1.id == :lush_actor_sample))
    assert Enum.any?(lifecycle.handle_info, &(&1.id == :lush_actor_tick))
  end

  test "actor tick intervals default when absent and accept any finite positive duration" do
    socket = %Phoenix.LiveView.Socket{
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    assert ActorRuntime.attach(socket).private.lush_view.actor_tick_interval_ms == 100

    long_interval_socket = ActorRuntime.attach(socket, tick_interval_ms: 2_500)
    assert long_interval_socket.private.lush_view.actor_tick_interval_ms == 2_500

    fractional_interval_socket = ActorRuntime.attach(socket, tick_interval_ms: 0.5)
    assert fractional_interval_socket.private.lush_view.actor_tick_interval_ms == 1

    for invalid_interval <- [0, -1, :fast, nil] do
      assert_raise ArgumentError, ~r/finite positive/, fn ->
        ActorRuntime.attach(socket, tick_interval_ms: invalid_interval)
      end
    end
  end

  test "connected initialization publishes a serializable actor snapshot" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 4, change_rate: 2, change_rate_base: 10, boundaries: {0, 20}}
            },
            vectors: [position: [:x]],
            reconciliation: :client_responsive
          ]
        ]
      )

    assert [["lush:actor_snapshot", snapshot]] = Phoenix.LiveView.Utils.get_push_events(socket)
    assert snapshot.actor == "pilot"
    assert snapshot.values == %{"x" => 4}
    assert snapshot.change_rates == %{"x" => 2}
    assert snapshot.change_rate_bases == %{"x" => 10}
    assert snapshot.boundaries == %{"x" => [0, 20]}
    assert snapshot.vectors == %{"position" => ["x"]}
    assert snapshot.reconciliation == :client_responsive
  end

  defp actor_socket(attributes, options \\ []) do
    options = Keyword.put_new(options, :vectors, [all_attributes: Map.keys(attributes)])

    LushView.lush(
      %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
      [actors: [pilot: Keyword.merge([attributes: attributes], options)]]
    )
  end
end
