defmodule LushView.ActorRuntimeTest do
  use ExUnit.Case, async: true

  alias LushView.ActorRuntime
  alias LushView.ActionCourse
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

  test "control vector and direct attribute inputs match the shared browser fixture" do
    fixture =
      "test/fixtures/control_input_parity.json"
      |> File.read!()
      |> JSON.decode!()

    for sample <- fixture["vector_cases"] do
      bases = Map.new(sample["bases"], fn {name, base} -> {fixture_attribute!(name), base} end)

      attributes =
        Map.new(bases, fn {name, base} -> {name, %{value: 0, change_rate_base: base}} end)

      vectors = [direction: Map.keys(attributes)]

      controls =
        sample["contributions"]
        |> Enum.with_index()
        |> Enum.map(fn {_contribution, index} ->
          {Enum.at([:first, :second, :third], index),
           [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]}
        end)

      socket = controlled_actor_socket(attributes, vectors, controls)

      sampled_at =
        socket.private.lush_view.actors.pilot.attributes
        |> Map.values()
        |> hd()
        |> Map.fetch!(:sampled_at)

      socket =
        sample["contributions"]
        |> Enum.with_index()
        |> Enum.reduce(socket, fn {fractions, index}, socket ->
          input = Map.new(fractions, fn {name, value} -> {fixture_attribute!(name), value} end)

          assert {:ok, socket} =
                   ActorRuntime.apply_control_input(
                     socket,
                     Enum.at([:first, :second, :third], index),
                     {:pilot, :vector, :direction},
                     input,
                     sampled_at
                   )

          socket
        end)

      Enum.each(sample["expected_rates"], fn {name, expected} ->
        assert_in_delta socket.private.lush_view.actors.pilot.attributes[
                          fixture_attribute!(name)
                        ].change_rate,
                        expected,
                        0.0001,
                        sample["name"]
      end)
    end

    for sample <- fixture["attribute_cases"] do
      socket =
        controlled_actor_socket(
          %{opacity: %{value: sample["value"], boundaries: List.to_tuple(sample["boundaries"])}},
          [],
          fade: [type: :keyboard, inputs: [{:pilot, :attribute, :opacity}]]
        )

      sampled_at = socket.private.lush_view.actors.pilot.attributes.opacity.sampled_at

      assert {:ok, socket} =
               ActorRuntime.apply_control_input(
                 socket,
                 :fade,
                 {:pilot, :attribute, :opacity},
                 sample["change_rate"],
                 sampled_at
               )

      assert_in_delta socket.private.lush_view.actors.pilot.attributes.opacity.change_rate,
                      sample["expected_change_rate"],
                      0.0001,
                      sample["name"]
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

  test "initial named action courses advance actor attributes within their boundaries" do
    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 0, boundaries: {0, 8}},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            initial_course: %{
              id: "patrol",
              steps: [
                LushView.step([
                  LushView.action(:x, target: 10, milliseconds: 100),
                  LushView.action(:opacity, target: 0.5, milliseconds: 100)
                ]),
                LushView.step([
                  LushView.action(:x, target: 0, milliseconds: 100),
                  LushView.action(:opacity, target: 1.0, milliseconds: 100)
                ])
              ],
              repeat: true
            }
          ]
        ]
      )

    started_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 100)

    assert socket.assigns.lush.pilot.x == 8
    assert socket.assigns.lush.pilot.opacity == 0.5
    assert socket.assigns.lush.pilot.__lush__.sample.course["id"] == "patrol"
    assert socket.private.lush_view.actors.pilot.active_course.id == "patrol"
  end

  test "replacement action courses start from the current named actor values" do
    socket = actor_socket(%{x: %{value: 0, boundaries: {0, 100}}}, vectors: [])
    started_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{id: "forward", steps: [LushView.action(:x, target: 20, milliseconds: 100)], repeat: false},
               started_at
             )

    socket = ActorRuntime.advance(socket, started_at + 50)
    assert socket.assigns.lush.pilot.x == 10

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{id: "return", steps: [LushView.action(:x, target: 0, milliseconds: 100)], repeat: false},
               started_at + 50
             )

    socket = ActorRuntime.advance(socket, started_at + 100)
    assert socket.assigns.lush.pilot.x == 5
    assert socket.private.lush_view.actors.pilot.active_course.id == "return"
  end

  test "action courses reject undeclared actor attributes without changing the socket" do
    socket = actor_socket(%{x: %{value: 0, boundaries: {0, 100}}}, vectors: [])
    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:error, "action references unknown attribute :z", ^socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{id: "invalid", steps: [LushView.action(:z, target: 10, milliseconds: 100)], repeat: false},
               sampled_at
             )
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
      actor_socket(
        %{
          x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}},
          y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
        },
        vectors: [direction: [:x, :y]]
      )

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

    socket = %{
      socket
      | private: Map.put(socket.private, :lifecycle, %Phoenix.LiveView.Lifecycle{})
    }

    socket = ActorRuntime.attach(socket, tick_interval_ms: 250)

    assert {:halt, %{accepted: true, actor: "pilot", sample: _}, socket} =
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
        ],
        controls: [
          direction_keys: [
            type: :keyboard,
            enabled: false,
            resume_held_keys: false,
            inputs: [{:pilot, :vector, :position}]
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

    assert snapshot.controls == %{
             "direction_keys" => %{
               type: "keyboard",
               enabled: false,
               resume_held_keys: false,
               inputs: [%{actor: "pilot", kind: "vector", name: "position"}]
             }
           }
  end

  test "control inputs validate bindings and derive normalized rates from configured bases" do
    socket =
      controlled_actor_socket(
        %{
          x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}},
          y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
        },
        [direction: [:x, :y]],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 0.5},
               sampled_at + 100
             )

    actor = socket.private.lush_view.actors.pilot
    assert actor.attributes.x.change_rate == 10
    assert actor.attributes.y.change_rate == 0
    assert socket.assigns.lush.pilot.x == 0
    assert socket.assigns.lush.pilot.y == 0
    assert socket.assigns.lush.pilot.__lush__.sample.change_rates == %{x: 10, y: 0}
  end

  test "control vector normalization preserves partial input and normalizes magnitudes above one" do
    socket =
      controlled_actor_socket(
        %{
          x: %{value: 0, change_rate_base: 20},
          y: %{value: 0, change_rate_base: 10}
        },
        [direction: [:x, :y]],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 0.5, y: 0},
               sampled_at
             )

    assert socket.private.lush_view.actors.pilot.attributes.x.change_rate == 10
    assert socket.private.lush_view.actors.pilot.attributes.y.change_rate == 0

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 3, y: 4},
               sampled_at
             )

    assert socket.private.lush_view.actors.pilot.attributes.x.change_rate == 12
    assert socket.private.lush_view.actors.pilot.attributes.y.change_rate == 8
  end

  test "simultaneous control inputs add vector fractions before normalization" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 0, change_rate_base: 20}, y: %{value: 0, change_rate_base: 10}},
        [direction: [:x, :y]],
        first: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]],
        second: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :first,
               {:pilot, :vector, :direction},
               %{x: 0.75, y: 0.75},
               sampled_at
             )

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :second,
               {:pilot, :vector, :direction},
               %{x: 0.75, y: 0.75},
               sampled_at
             )

    assert_in_delta socket.private.lush_view.actors.pilot.attributes.x.change_rate,
                    14.1421356,
                    0.0001

    assert_in_delta socket.private.lush_view.actors.pilot.attributes.y.change_rate,
                    7.0710678,
                    0.0001
  end

  test "attribute control rates are raw and obey outward and inward boundary rules" do
    socket =
      controlled_actor_socket(
        %{opacity: %{value: 0, boundaries: {0, 1}}},
        [],
        fade: [type: :keyboard, inputs: [{:pilot, :attribute, :opacity}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.opacity.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :fade,
               {:pilot, :attribute, :opacity},
               -0.25,
               sampled_at
             )

    assert socket.private.lush_view.actors.pilot.attributes.opacity.change_rate == 0

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :fade,
               {:pilot, :attribute, :opacity},
               0.25,
               sampled_at
             )

    assert socket.private.lush_view.actors.pilot.attributes.opacity.change_rate == 0.25
  end

  test "disabled control rejects new inputs atomically and leaves active runtime behavior intact" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 20, change_rate_base: 10}},
        [direction: [:x]],
        move: [type: :keyboard, enabled: false, inputs: [{:pilot, :vector, :direction}]]
      )

    actor = socket.private.lush_view.actors.pilot

    {:ok, active_course} =
      ActionCourse.start_course(
        %{id: "course-1", steps: [LushView.action(:x, add: 0, milliseconds: 10_000)], repeat: false},
        actor.attributes,
        actor.attributes.x.sampled_at
      )

    actor =
      Map.put(actor, :active_course, active_course)

    socket = put_in(socket.private.lush_view.actors.pilot, actor)

    assert {:error, :control_disabled, ^socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 1},
               actor.attributes.x.sampled_at + 100
             )

    assert {:ok, socket} = ActorRuntime.set_control_enabled(socket, :move, true)
    assert socket.assigns.lush.pilot.__lush__.controls.move.enabled
    assert socket.private.lush_view.actors.pilot.active_course.id == "course-1"

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 1},
               actor.attributes.x.sampled_at + 100
             )

    assert socket.private.lush_view.actors.pilot.attributes.x.change_rate == 10
    assert socket.private.lush_view.actors.pilot.active_course.id == "course-1"
  end

  test "control input rejects unknown or unbound targets without changing the socket" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 0, change_rate_base: 10}},
        [direction: [:x]],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:error, :unknown_control, ^socket} =
             ActorRuntime.apply_control_input(
               socket,
               :missing,
               {:pilot, :vector, :direction},
               %{x: 1},
               sampled_at
             )

    assert {:error, :unbound_control_input, ^socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :attribute, :x},
               10,
               sampled_at
             )
  end

  test "implicit actor sample events validate control bindings and ignore client change rates" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 0, change_rate_base: 20}, y: %{value: 0, change_rate_base: 10}},
        [direction: [:x, :y]],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors.pilot.attributes.x.sampled_at

    assert {:halt, %{accepted: true, actor: "pilot", sample: _}, socket} =
             ActorRuntime.handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "pilot",
                 "control" => "move",
                 "input" => %{
                   "kind" => "vector",
                   "name" => "direction",
                   "fractions" => %{"x" => 0.5}
                 },
                 "sampled_at_ms" => 100,
                 "values" => %{"x" => 0, "y" => 0},
                 "change_rates" => %{"x" => 999, "y" => 999},
                 "position_age_ms" => 0
               },
               socket,
               sampled_at + 100
             )

    actor = socket.private.lush_view.actors.pilot
    assert actor.attributes.x.change_rate == 10
    assert actor.attributes.y.change_rate == 0
  end

  defp actor_socket(attributes, options \\ []) do
    options = Keyword.put_new(options, :vectors, all_attributes: Map.keys(attributes))

    LushView.lush(
      %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
      actors: [pilot: Keyword.merge([attributes: attributes], options)]
    )
  end

  defp controlled_actor_socket(attributes, vectors, controls) do
    actor_options = [attributes: attributes, vectors: vectors]

    LushView.lush(
      %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
      actors: [pilot: actor_options],
      controls: controls
    )
  end

  defp fixture_attribute!("x"), do: :x
  defp fixture_attribute!("y"), do: :y
  defp fixture_attribute!("opacity"), do: :opacity
end
