defmodule LushView.ActorRuntimeTest do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
  use ExUnit.Case, async: true

  alias LushView.ActorRuntime
  alias LushView.ActionCourse

  test "attribute delta control applies once and respects boundaries" do
    socket =
      controlled_actor_socket(%{yaw: %{value: 10, boundaries: {-90, 90}}}, [],
        look: [type: :custom, inputs: [{:pilot, :attribute, :yaw}]]
      )

    now = socket.private.lush_view.actors["pilot"].attributes.yaw.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :look,
               {:pilot, :attribute, :yaw},
               {:delta, 7},
               now
             )

    assert socket.private.lush_view.actors["pilot"].attributes.yaw.value == 17

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :look,
               {:pilot, :attribute, :yaw},
               {:delta, 100},
               now
             )

    assert socket.private.lush_view.actors["pilot"].attributes.yaw.value == 90

    assert {:error, :invalid_delta, _} =
             ActorRuntime.apply_control_input(
               socket,
               :look,
               {:pilot, :attribute, :yaw},
               {:delta, "bad"},
               now
             )
  end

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

      vectors = [direction: List.to_tuple(Map.keys(attributes))]

      controls =
        sample["contributions"]
        |> Enum.with_index()
        |> Enum.map(fn {_contribution, index} ->
          {Enum.at([:first, :second, :third], index),
           [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]}
        end)

      socket = controlled_actor_socket(attributes, vectors, controls)

      sampled_at =
        socket.private.lush_view.actors["pilot"].attributes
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
        assert_in_delta socket.private.lush_view.actors["pilot"].attributes[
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

      sampled_at = socket.private.lush_view.actors["pilot"].attributes.opacity.sampled_at

      assert {:ok, socket} =
               ActorRuntime.apply_control_input(
                 socket,
                 :fade,
                 {:pilot, :attribute, :opacity},
                 sample["change_rate"],
                 sampled_at
               )

      assert_in_delta socket.private.lush_view.actors["pilot"].attributes.opacity.change_rate,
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
    assert runtime.actors["pilot"].attributes.energy.value == 10
    assert runtime.actors["pilot"].attributes.energy.change_rate == -2
    assert runtime.actors["pilot"].attributes.energy.change_rate_base == 4
    assert runtime.actors["pilot"].attributes.heading.value == 90.0
    assert runtime.actors["drone"].attributes.altitude.value == 5

    sampled_at = runtime.actors["pilot"].attributes.energy.sampled_at
    socket = ActorRuntime.advance(socket, sampled_at + 1_000)

    assert socket.assigns.lush.pilot.energy == 8
    assert socket.assigns.lush.pilot.heading == 120.0
    assert socket.assigns.lush.pilot.visible == 1
    assert socket.assigns.lush.drone.altitude == 8
    assert socket.private.lush_view.actors["pilot"].attributes.energy.value == 8
    assert socket.private.lush_view.actors["pilot"].attributes.energy.change_rate == -2
    assert socket.private.lush_view.actors["pilot"].attributes.energy.change_rate_base == 4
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
                  LushView.Actor.attr_move(:x, target(10), milliseconds(100)),
                  LushView.Actor.attr_move(:opacity, target(0.5), milliseconds(100))
                ]),
                LushView.step([
                  LushView.Actor.attr_move(:x, target(0), milliseconds(100)),
                  LushView.Actor.attr_move(:opacity, target(1.0), milliseconds(100))
                ])
              ],
              repeat: true
            }
          ]
        ]
      )

    started_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 100)

    assert socket.assigns.lush.pilot.x == 8
    assert socket.assigns.lush.pilot.opacity == 0.5
    assert socket.assigns.lush.pilot.__lush__.sample.course["id"] == "patrol"
    assert socket.private.lush_view.actors["pilot"].active_course.id == "patrol"
  end

  test "a state-dependent overflow in a later course action invalidates cleanly" do
    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 1.0e308}},
            initial_course: %{
              id: "invalid-later-step",
              steps: [
                LushView.Actor.attr_move(:x, target(-1.0e308), flat_rate(1.0e308)),
                LushView.Actor.attr_move(:x, target(1.0e308), base_rate(1))
              ],
              repeat: false
            }
          ]
        ]
      )

    started_at = socket.private.lush_view.actors["pilot"].active_course.started_at
    socket = ActorRuntime.advance(socket, started_at + 100)
    socket = ActorRuntime.advance(socket, started_at + 1_000)

    assert socket.assigns.lush.pilot.x == -1.0e308
    assert is_nil(socket.private.lush_view.actors["pilot"].active_course)
    assert is_nil(socket.assigns.lush.pilot.__lush__.sample.course)
  end

  test "a statically invalid initial action course raises a contextual configuration error" do
    assert_raise ArgumentError,
                 "rate magnitude must be finite and positive for action on :x",
                 fn ->
                   LushView.lush(
                     %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
                     actors: [
                       pilot: [
                         attributes: %{x: %{value: 0}},
                         initial_course: %{
                           id: "invalid-initial-step",
                           steps: [LushView.Actor.attr_move(:x, target(10), flat_rate(0))],
                           repeat: false
                         }
                       ]
                     ]
                   )
                 end
  end

  test "replacement action courses start from the current named actor values" do
    socket = actor_socket(%{x: %{value: 0, boundaries: {0, 100}}}, vectors: [])
    started_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{
                 id: "forward",
                 steps: [LushView.Actor.attr_move(:x, target(20), milliseconds(100))],
                 repeat: false
               },
               started_at
             )

    socket = ActorRuntime.advance(socket, started_at + 50)
    assert socket.assigns.lush.pilot.x == 10

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{
                 id: "return",
                 steps: [LushView.Actor.attr_move(:x, target(0), milliseconds(100))],
                 repeat: false
               },
               started_at + 50
             )

    socket = ActorRuntime.advance(socket, started_at + 100)
    assert socket.assigns.lush.pilot.x == 5
    assert socket.private.lush_view.actors["pilot"].active_course.id == "return"
  end

  test "course-only actors schedule server ticks while their action course is active" do
    socket = course_runtime_socket(timer_hook?: true)
    runtime = socket.private.lush_view

    assert runtime.actors["pilot"].active_course
    assert runtime.actor_tick_scheduled?
    assert Process.read_timer(runtime.actor_tick_timer)
    Process.cancel_timer(runtime.actor_tick_timer)
  end

  test "timer ticks advance active courses and publish their changing actor values" do
    socket = course_runtime_socket(moving_actor?: true, timer_hook?: true)
    runtime = socket.private.lush_view
    timer = runtime.actor_tick_timer
    Process.cancel_timer(timer)

    runner = runtime.actors["runner"]
    runner = put_in(runner.attributes.y.sampled_at, runner.attributes.y.sampled_at - 1_000)
    course_actor = runtime.actors["pilot"]
    original_course_sampled_at = course_actor.active_course.progress.sampled_at

    course_actor =
      put_in(
        course_actor.active_course.progress.sampled_at,
        original_course_sampled_at - 1_000
      )

    socket =
      socket
      |> put_in(
        [
          Access.key(:private),
          Access.key(:lush_view),
          Access.key(:actors),
          Access.key("runner")
        ],
        runner
      )
      |> put_in(
        [
          Access.key(:private),
          Access.key(:lush_view),
          Access.key(:actors),
          Access.key("pilot")
        ],
        course_actor
      )

    course_sample = socket.assigns.lush.pilot.__lush__.sample

    assert {:halt, socket} = Phoenix.LiveView.Lifecycle.handle_info(:lush_actor_tick, socket)

    updated = socket.private.lush_view
    assert updated.actors["pilot"].active_course.progress.sampled_at >= original_course_sampled_at

    assert updated.actors["pilot"].attributes.x.value > course_actor.attributes.x.value
    assert socket.assigns.lush.pilot.__lush__.sample != course_sample
    assert socket.assigns.lush.pilot.__lush__.sample.course["id"] == "pilot-course"
    assert socket.assigns.lush.pilot.x == updated.actors["pilot"].attributes.x.value
    assert socket.assigns.lush.runner.y > 0

    if updated.actor_tick_timer, do: Process.cancel_timer(updated.actor_tick_timer)
  end

  test "timer ticks advance pause progress without publishing unchanged values or rates" do
    socket = course_runtime_socket(timer_hook?: true, pause_course?: true)
    runtime = socket.private.lush_view
    Process.cancel_timer(runtime.actor_tick_timer)

    actor = runtime.actors["pilot"]
    original_progress = actor.active_course.progress
    original_sampled_at = original_progress.sampled_at
    actor = put_in(actor.active_course.progress.sampled_at, original_sampled_at - 1_000)
    socket = put_in(socket.private.lush_view.actors["pilot"], actor)
    socket = %{socket | assigns: Map.put(socket.assigns, :__changed__, %{})}
    sample = socket.assigns.lush.pilot.__lush__.sample

    assert {:halt, socket} = Phoenix.LiveView.Lifecycle.handle_info(:lush_actor_tick, socket)

    assert socket.assigns.__changed__ == %{}
    assert socket.assigns.lush.pilot.__lush__.sample == sample
    progressed = socket.private.lush_view.actors["pilot"].active_course.progress
    assert progressed.sampled_at >= original_sampled_at
    assert progressed.step_elapsed_ms > original_progress.step_elapsed_ms
    assert socket.private.lush_view.actors["pilot"].attributes.x.value == 0
    Process.cancel_timer(socket.private.lush_view.actor_tick_timer)
  end

  test "replacing a course lazily advances only that actor before publishing the replacement" do
    socket = course_runtime_socket(include_drone?: true)
    runtime = socket.private.lush_view
    sampled_at = runtime.actors["pilot"].active_course.started_at
    drone_before = runtime.actors["drone"]
    drone_sample = socket.assigns.lush.drone.__lush__.sample

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{
                 id: "replacement",
                 steps: [LushView.Actor.attr_move(:x, add(-50), milliseconds(500))],
                 repeat: false
               },
               sampled_at + 500
             )

    updated = socket.private.lush_view
    assert updated.actors["pilot"].attributes.x.value == 50
    assert updated.actors["pilot"].active_course.origin.x == 50
    assert updated.actors["pilot"].active_course.progress.sampled_at == sampled_at + 500

    assert updated.actors["drone"].active_course.progress.sampled_at ==
             drone_before.active_course.progress.sampled_at

    assert updated.actors["drone"].attributes.y.value == drone_before.attributes.y.value
    assert socket.assigns.lush.drone.__lush__.sample == drone_sample
    assert socket.assigns.lush.drone.y == drone_before.attributes.y.value
  end

  test "reconciliation lazily advances only the actor being reconciled" do
    socket = course_runtime_socket(include_drone?: true)
    runtime = socket.private.lush_view
    sampled_at = runtime.actors["pilot"].active_course.started_at
    drone_before = runtime.actors["drone"]
    drone_sample = socket.assigns.lush.drone.__lush__.sample

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 1, values: %{x: 0}, change_rates: %{x: 0}, position_age_ms: 0},
               sampled_at + 500
             )

    updated = socket.private.lush_view
    assert updated.actors["pilot"].attributes.x.value == 50
    assert updated.actors["pilot"].active_course.progress.sampled_at == sampled_at + 500

    assert updated.actors["drone"].active_course.progress.sampled_at ==
             drone_before.active_course.progress.sampled_at

    assert updated.actors["drone"].attributes.y.value == drone_before.attributes.y.value
    assert socket.assigns.lush.drone.__lush__.sample == drone_sample
    assert socket.assigns.lush.drone.y == drone_before.attributes.y.value
  end

  test "control input lazily advances only its actor before publishing" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10}},
            vectors: [direction: {:x}],
            initial_course: %{
              id: "pilot-course",
              steps: [LushView.Actor.attr_move(:x, add(100), milliseconds(1_000))],
              repeat: true
            }
          ],
          drone: [
            attributes: %{y: %{value: 0}},
            initial_course: %{
              id: "drone-course",
              steps: [LushView.Actor.attr_move(:y, add(100), milliseconds(1_000))],
              repeat: true
            }
          ]
        ],
        controls: [move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]]
      )

    runtime = socket.private.lush_view
    sampled_at = runtime.actors["pilot"].active_course.started_at
    drone_before = runtime.actors["drone"]
    drone_sample = socket.assigns.lush.drone.__lush__.sample

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 1},
               sampled_at + 500
             )

    updated = socket.private.lush_view
    assert updated.actors["pilot"].attributes.x.value == 50
    assert updated.actors["pilot"].active_course.progress.sampled_at == sampled_at + 500

    assert updated.actors["drone"].active_course.progress.sampled_at ==
             drone_before.active_course.progress.sampled_at

    assert updated.actors["drone"].attributes.y.value == drone_before.attributes.y.value
    assert socket.assigns.lush.drone.__lush__.sample == drone_sample
    assert socket.assigns.lush.drone.y == drone_before.attributes.y.value
  end

  test "explicit actor advancement still advances and publishes every actor" do
    socket = course_runtime_socket(include_drone?: true)
    sampled_at = socket.private.lush_view.actors["pilot"].active_course.started_at

    socket = ActorRuntime.advance(socket, sampled_at + 500)

    assert socket.assigns.lush.pilot.x == 50
    assert socket.assigns.lush.drone.y == 50

    assert socket.private.lush_view.actors["pilot"].active_course.progress.sampled_at ==
             sampled_at + 500

    assert socket.private.lush_view.actors["drone"].active_course.progress.sampled_at ==
             sampled_at + 500
  end

  test "action courses reject undeclared actor attributes without changing the socket" do
    socket = actor_socket(%{x: %{value: 0, boundaries: {0, 100}}}, vectors: [])
    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:error, "action references unknown attribute :z", ^socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{
                 id: "invalid",
                 steps: [LushView.Actor.attr_move(:z, target(10), milliseconds(100))],
                 repeat: false
               },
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

    state = socket.private.lush_view.actors["pilot"]
    assert state.last_client_sampled_at == 100
    assert state.targets.x == 100
    assert state.target_change_rates.x == 0
  end

  test "client-responsive reconciliation projects a pre-snap report through transit delay" do
    socket =
      actor_socket(
        %{x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}}},
        reconciliation: %{policy: :client_responsive}
      )

    # The browser generated this pre-snap trajectory sample inside its local
    # recovery interval. It reaches the server 300 ms later, after that local
    # interval has expired; transit must project the sample, not extend it.
    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 1_300,
                 position_server_timestamp_ms: 1_300,
                 values: %{x: 81},
                 change_rates: %{x: 10}
               },
               1_600
             )

    actor = socket.private.lush_view.actors["pilot"]
    assert actor.targets.x == 84
    assert actor.target_change_rates.x == 10
  end

  test "server pursues stationary client targets from either side at base capacity" do
    socket = actor_socket(%{x: %{value: 50, change_rate_base: 20, boundaries: {0, 100}}})

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: 1_000,
                 values: %{x: 10},
                 change_rates: %{x: 0}
               },
               1_000
             )

    socket = ActorRuntime.advance(socket, 2_000)
    assert socket.assigns.lush.pilot.x == 30
    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == -20

    socket = actor_socket(%{x: %{value: 0, change_rate_base: 10}})

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: 1_000,
                 values: %{x: 20},
                 change_rates: %{x: 0}
               },
               1_000
             )

    socket = ActorRuntime.advance(socket, 4_000)
    assert socket.assigns.lush.pilot.x == 20
    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == 0
  end

  test "client-responsive reconciliation pursues a stopped endpoint over an active stop course" do
    socket =
      actor_socket(
        %{x: %{value: 78.6, change_rate_base: 180, boundaries: {40, 360}}},
        reconciliation: %{policy: :client_responsive, snap_threshold: 0}
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.set_action_course(
               socket,
               :pilot,
               %{
                 id: "stop",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
               },
               sampled_at
             )

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: sampled_at,
                 values: %{x: 53.166},
                 change_rates: %{x: 0}
               },
               sampled_at
             )

    socket = ActorRuntime.advance(socket, sampled_at + 100)

    assert_in_delta socket.assigns.lush.pilot.x,
                    60.6,
                    0.001,
                    "the active stop course must not suppress pursuit toward the client's endpoint"

    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == -180
  end

  test "client-authoritative policy adopts the projected client sample without server pursuit" do
    socket =
      actor_socket(
        %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
        reconciliation: %{policy: :client_authoritative}
      )

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 values: %{x: 20},
                 change_rates: %{x: 10},
                 position_age_ms: 500
               },
               1_000
             )

    actor = socket.private.lush_view.actors["pilot"]
    assert_in_delta actor.attributes.x.value, 25, 0.0001
    assert actor.attributes.x.change_rate == 10
    assert actor.targets == %{}
    assert actor.target_change_rates == %{}
    assert is_nil(actor.target_sampled_at)

    socket = ActorRuntime.advance(socket, 1_500)
    assert_in_delta socket.private.lush_view.actors["pilot"].attributes.x.value, 30, 0.0001
  end

  test "client-authoritative samples update server state without echoing actor snapshots" do
    socket = %Phoenix.LiveView.Socket{
      transport_pid: self(),
      assigns: %{__changed__: %{}},
      private: %{live_temp: %{push_events: []}}
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10}},
            reconciliation: :client_authoritative
          ]
        ]
      )

    assert [["lush:actor_runtime_initialized", _], ["lush:actor_snapshot", _]] =
             initial_events =
             Phoenix.LiveView.Utils.get_push_events(socket)

    assert {:halt, %{accepted: true, actor: "pilot"} = reply, socket} =
             handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "pilot",
                 "sampled_at_ms" => 100,
                 "values" => %{"x" => 20},
                 "change_rates" => %{"x" => 10}
               },
               socket,
               1_000
             )

    assert socket.private.lush_view.actors["pilot"].attributes.x.value == 20
    assert Phoenix.LiveView.Utils.get_push_events(socket) == initial_events
    refute Map.has_key?(reply, :sample)

    socket = ActorRuntime.advance(socket, 1_100)
    assert Phoenix.LiveView.Utils.get_push_events(socket) == initial_events
  end

  test "client-authoritative samples keep the configured course timeline but drive actor values" do
    socket =
      actor_socket(
        %{x: %{value: 0, change_rate_base: 100, boundaries: {0, 200}}},
        reconciliation: %{policy: :client_authoritative}
      )

    started_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.set_action_course(
               socket,
               :pilot,
               %{
                 id: "configured-course",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, add(100), milliseconds(1_000))]
               },
               started_at
             )

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{sampled_at_ms: 100, values: %{x: 80}, change_rates: %{x: 20}},
               started_at + 500
             )

    actor = socket.private.lush_view.actors["pilot"]
    assert actor.attributes.x.value == 80
    assert actor.attributes.x.change_rate == 20
    assert actor.active_course.id == "configured-course"
    assert actor.active_course.progress.step_elapsed_ms == 500

    socket = ActorRuntime.advance(socket, started_at + 600)
    actor = socket.private.lush_view.actors["pilot"]
    assert_in_delta actor.attributes.x.value, 82, 0.0001
    assert actor.active_course.id == "configured-course"
    assert actor.active_course.progress.step_elapsed_ms == 600
  end

  test "vector pursuit uses normalized direction and per-attribute base capacities without overshoot" do
    socket =
      actor_socket(
        %{
          x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}},
          y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
        },
        vectors: [direction: {:x, :y}]
      )

    assert {:ok, socket} =
             ActorRuntime.reconcile(
               socket,
               :pilot,
               %{
                 sampled_at_ms: 100,
                 position_server_timestamp_ms: 1_000,
                 values: %{x: 100, y: 100},
                 change_rates: %{x: 0, y: 0}
               },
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

    newer = %{
      sampled_at_ms: 200,
      position_server_timestamp_ms: 1_000,
      values: %{x: 10},
      change_rates: %{x: 0}
    }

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
        vectors: [first: {:x, :y}, second: {:x}]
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
             handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "pilot",
                 "sampled_at_ms" => 100,
                 "values" => %{"x" => 10},
                 "change_rates" => %{"x" => 0},
                 "position_server_timestamp_ms" => 1_000
               },
               socket,
               1_000
             )

    assert socket.private.lush_view.actor_tick_scheduled?
    assert Process.read_timer(socket.private.lush_view.actor_tick_timer)
    Process.cancel_timer(socket.private.lush_view.actor_tick_timer)

    assert {:halt, %{accepted: false}, ^socket} =
             handle_event_at(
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

  test "ActorRuntime on_mount attaches actor event and timer hooks automatically" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}},
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    assert {:cont, socket} = ActorRuntime.on_mount(:default, %{}, %{}, socket)
    lifecycle = socket.private.lifecycle

    assert Enum.any?(lifecycle.handle_event, &(&1.id == :lush_actor_sample))
    assert Enum.any?(lifecycle.handle_info, &(&1.id == :lush_actor_tick))
  end

  test "actor runtime answers clock pings with server monotonic time" do
    socket = %Phoenix.LiveView.Socket{}

    assert {:halt, %{server_time_ms: server_time_ms}, ^socket} =
             ActorRuntime.handle_event("lush:clock_ping", %{}, socket)

    assert is_integer(server_time_ms)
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

  test "actor snapshots expose the configured tick interval to the browser" do
    socket = %Phoenix.LiveView.Socket{
      transport_pid: self(),
      assigns: %{__changed__: %{}},
      private: %{
        lifecycle: %Phoenix.LiveView.Lifecycle{},
        live_temp: %{push_events: []}
      }
    }

    socket = ActorRuntime.attach(socket, tick_interval_ms: 250)

    socket =
      LushView.lush(socket,
        actors: [pilot: [attributes: %{x: %{value: 0}}]]
      )

    assert [
             ["lush:actor_runtime_initialized", %{session: _}],
             ["lush:actor_snapshot", snapshot]
           ] = Phoenix.LiveView.Utils.get_push_events(socket)

    assert snapshot.actor_tick_interval_ms == 250
  end

  test "connected initialization publishes a serializable actor snapshot" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 4, change_rate: 2, change_rate_base: 10, boundaries: {0, 20}},
              y: %{value: 5, change_rate_base: 10, boundaries: {0, 20}}
            },
            vectors: [position: {:x, :y}],
            reconciliation: :client_responsive
          ]
        ],
        controls: [
          direction_keys: [
            type: :keyboard,
            button_set: :arrows,
            enabled: false,
            resume_held_keys: false,
            inputs: [{:pilot, :vector, :position}]
          ]
        ]
      )

    assert [
             ["lush:actor_runtime_initialized", %{session: _}],
             ["lush:actor_snapshot", snapshot]
           ] = Phoenix.LiveView.Utils.get_push_events(socket)

    assert snapshot.actor == "pilot"
    assert snapshot.values == %{"x" => 4, "y" => 5}
    assert snapshot.change_rates == %{"x" => 2, "y" => 0}
    assert snapshot.change_rate_bases == %{"x" => 10, "y" => 10}
    assert snapshot.boundaries == %{"x" => [0, 20], "y" => [0, 20]}
    assert snapshot.vectors == %{"position" => ["x", "y"]}
    assert snapshot.reconciliation == :client_responsive

    serial = socket.private.lush_view.actors["pilot"].serial

    assert snapshot.controls == %{
             "direction_keys" => %{
               type: "keyboard",
               button_set: "arrows",
               enabled: false,
               resume_held_keys: false,
               inputs: [%{actor: "pilot", serial: serial, kind: "vector", name: "position"}]
             }
           }
  end

  test "connected actor snapshots serialize explicit keyboard and mouse button mappings" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 4, change_rate_base: 10},
              y: %{value: 6, change_rate_base: 10},
              opacity: %{value: 0.8}
            },
            vectors: [position: {:x, :y}]
          ]
        ],
        controls: [
          move: [
            type: :keyboard,
            button_set: [
              {"KeyI", :x, 0.75},
              {{:mouse_button, :right}, :y, -0.5}
            ],
            inputs: [{:pilot, :vector, :position}]
          ],
          fade: [
            type: :keyboard,
            button_set: [{:Space, 0.25}],
            inputs: [{:pilot, :attribute, :opacity}]
          ],
          generic: [type: :keyboard, inputs: [{:pilot, :attribute, :opacity}]]
        ]
      )

    assert [
             ["lush:actor_runtime_initialized", %{session: _}],
             ["lush:actor_snapshot", snapshot]
           ] = Phoenix.LiveView.Utils.get_push_events(socket)

    serial = socket.private.lush_view.actors["pilot"].serial

    assert snapshot.controls == %{
             "move" => %{
               type: "keyboard",
               button_set: [
                 %{key: "KeyI", dimension: "x", amount: 0.75},
                 %{key: %{mouse_button: "right"}, dimension: "y", amount: -0.5}
               ],
               enabled: true,
               resume_held_keys: true,
               inputs: [%{actor: "pilot", serial: serial, kind: "vector", name: "position"}]
             },
             "fade" => %{
               type: "keyboard",
               button_set: [%{key: "Space", amount: 0.25}],
               enabled: true,
               resume_held_keys: true,
               inputs: [%{actor: "pilot", serial: serial, kind: "attribute", name: "opacity"}]
             },
             "generic" => %{
               type: "keyboard",
               button_set: nil,
               enabled: true,
               resume_held_keys: true,
               inputs: [%{actor: "pilot", serial: serial, kind: "attribute", name: "opacity"}]
             }
           }
  end

  test "trigger control starts server-selected courses in declaration order and rejects replayed requests" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    first_course = %{
      id: "first",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, target(20), milliseconds(1_000))]
    }

    second_course = %{
      id: "second",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, target(40), milliseconds(1_000))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10}},
            reconciliation: %{policy: :client_responsive}
          ]
        ],
        controls: [
          sequence: [type: :trigger, courses: [{:pilot, first_course}, {:pilot, second_course}]]
        ]
      )

    assert [
             ["lush:actor_runtime_initialized", %{session: _}],
             ["lush:actor_snapshot", snapshot]
           ] = Phoenix.LiveView.Utils.get_push_events(socket)

    control = snapshot.controls["sequence"]
    assert control.input_index == 0
    assert is_binary(control.course_id_prefix)
    assert Enum.map(control.courses, & &1.actor) == ["pilot", "pilot"]
    assert control.courses |> Enum.map(& &1.definition["id"]) == ["first", "second"]

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, first_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{"control" => "sequence", "input_index" => 1},
               socket,
               sampled_at + 10
             )

    assert first_reply.accepted
    first = socket.private.lush_view.actors["pilot"].active_course
    assert first.id == "#{control.course_id_prefix}-1"
    assert first.started_at == sampled_at + 10
    assert first.origin == %{x: 0}
    assert socket.private.lush_view.actors["pilot"].attributes.x.value == 0
    assert Keyword.fetch!(hd(hd(first.steps).actions).factors, :target) == 20

    assert {:halt, second_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{"control" => "sequence", "input_index" => 2},
               socket,
               sampled_at + 20
             )

    assert second_reply.accepted
    second = socket.private.lush_view.actors["pilot"].active_course
    assert second.id == "#{control.course_id_prefix}-2"
    assert Keyword.fetch!(hd(hd(second.steps).actions).factors, :target) == 40

    assert {:halt, replay_reply, unchanged} =
             handle_event_at(
               "lush:control_trigger",
               %{"control" => "sequence", "input_index" => 2},
               socket,
               sampled_at + 30
             )

    refute replay_reply.accepted
    assert replay_reply.reason == :stale_input_index
    assert unchanged.private.lush_view.actors["pilot"].active_course.id == second.id

    assert {:halt, malformed_reply, unchanged} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "sequence",
                 "input_index" => 4,
                 "started_at_ms" => sampled_at,
                 "origin_values" => %{"x" => 12}
               },
               socket,
               sampled_at + 30
             )

    refute malformed_reply.accepted
    assert malformed_reply.reason == :client_course_not_allowed
    assert unchanged.private.lush_view.actors["pilot"].active_course.id == second.id

    assert {:halt, injected_reply, unchanged} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "sequence",
                 "input_index" => 3,
                 "course" => %{"id" => "client-course", "steps" => []}
               },
               socket,
               sampled_at + 30
             )

    refute injected_reply.accepted
    assert injected_reply.reason == :client_course_not_allowed
    assert unchanged.private.lush_view.actors["pilot"].active_course.id == second.id

    assert {:halt, gap_reply, with_gap} =
             handle_event_at(
               "lush:control_trigger",
               %{"control" => "sequence", "input_index" => 4},
               socket,
               sampled_at + 40
             )

    assert gap_reply.accepted

    assert with_gap.private.lush_view.actors["pilot"].active_course.id ==
             "#{control.course_id_prefix}-4"

    assert {:ok, disabled} = ActorRuntime.set_control_enabled(with_gap, :sequence, false)
    refute disabled.private.lush_view.controls.sequence.enabled
  end

  test "furthest-progress computes the endpoint from its configured course, not client values" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "shared-cycle",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, flat_rate(10), milliseconds(1_000))]
    }

    stop_course = %{
      id: "hold",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [motion: [type: :trigger, courses: [{:pilot, stop_course}]]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "shared-cycle",
                   "progress" => %{"cycle" => 0, "step_index" => 0, "remaining_ms" => 800},
                   "values" => %{"x" => 99},
                   "change_rates" => %{"x" => 99}
                 }
               },
               socket,
               sampled_at + 100
             )

    assert reply.accepted, inspect(reply)
    refute Map.get(reply, :pending, false)

    assert socket.private.lush_view.actors["pilot"].active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-1"

    assert socket.private.lush_view.actors["pilot"].active_course.origin == %{x: 2.0}
    assert socket.private.lush_view.actors["pilot"].attributes.x.value == 2.0
  end

  test "furthest-progress rejects a cursor whose remaining time exceeds its step" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "shared-cycle",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, flat_rate(10), milliseconds(1_000))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [
          motion: [
            type: :trigger,
            courses: [
              {:pilot,
               %{
                 id: "hold",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
               }}
            ]
          ]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, reply, unchanged} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "shared-cycle",
                   "progress" => %{"cycle" => 0, "step_index" => 0, "remaining_ms" => 1_001}
                 }
               },
               socket,
               sampled_at
             )

    refute reply.accepted
    assert reply.reason == :invalid_course_progress
    assert unchanged.private.lush_view.actors["pilot"].active_course.id == "shared-cycle"
  end

  test "furthest-progress rejects a malformed future-step cursor without rewinding server state" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "two-steps",
      repeat: true,
      steps: [
        LushView.Actor.attr_move(:x, add(1), milliseconds(1_000)),
        LushView.Actor.attr_move(:x, add(1), milliseconds(500))
      ]
    }

    hold_course = %{
      id: "hold",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 1, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [motion: [type: :trigger, courses: [{:pilot, hold_course}]]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "two-steps",
                   "progress" => %{"cycle" => 0, "step_index" => 1, "remaining_ms" => 1_000}
                 }
               },
               socket,
               sampled_at
             )

    assert reply.pending
    socket = ActorRuntime.advance(socket, sampled_at)

    actor = socket.private.lush_view.actors["pilot"]

    assert actor.active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-1"

    assert actor.active_course.origin == %{x: 1}
    assert actor.attributes.x.value == 1

    snapshot =
      Phoenix.LiveView.Utils.get_push_events(socket)
      |> List.last()
      |> Enum.at(1)

    assert snapshot.furthest_progress_winner == "server"
    assert snapshot.furthest_progress_rejected == "invalid_course_progress"
  end

  test "furthest-progress catches up repeating courses over ticks without trusting endpoint values" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "accumulating-repeat",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(1), milliseconds(1_000))]
    }

    hold_course = %{
      id: "hold",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 1, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [motion: [type: :trigger, courses: [{:pilot, hold_course}]]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "accumulating-repeat",
                   "progress" => %{"cycle" => 2, "step_index" => 0, "remaining_ms" => 500},
                   "values" => %{"x" => 90}
                 }
               },
               socket,
               sampled_at
             )

    assert reply.accepted
    assert reply.pending
    assert socket.private.lush_view.actors["pilot"].active_course.id == "accumulating-repeat"
    assert socket.private.lush_view.actors["pilot"].attributes.x.value == 0

    socket =
      Enum.reduce(1..3, socket, fn _, socket -> ActorRuntime.advance(socket, sampled_at) end)

    actor = socket.private.lush_view.actors["pilot"]

    assert actor.active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-1"

    assert actor.active_course.origin.x == 2.5
    assert actor.attributes.x.value == 2.5
  end

  test "a newer trigger supersedes an in-progress furthest-progress catch-up" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "moving",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(1), milliseconds(1_000))]
    }

    first_course = %{
      id: "first",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    second_course = %{
      id: "second",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(5), milliseconds(500))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [
          motion: [type: :trigger, courses: [{:pilot, first_course}, {:pilot, second_course}]]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, pending_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "moving",
                   "progress" => %{"cycle" => 100, "step_index" => 0, "remaining_ms" => 500}
                 }
               },
               socket,
               sampled_at
             )

    assert pending_reply.pending

    assert {:halt, latest_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{"control" => "motion", "input_index" => 2},
               socket,
               sampled_at
             )

    assert latest_reply.accepted
    refute Map.get(latest_reply, :pending, false)
    actor = socket.private.lush_view.actors["pilot"]

    assert actor.active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-2"

    refute actor.pending_action_course
  end

  test "a newer trigger with an unrelated checkpoint cancels catch-up and publishes server state" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "moving",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(1), milliseconds(1_000))]
    }

    first_course = %{
      id: "first",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(5), milliseconds(500))]
    }

    second_course = %{
      id: "second",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(500))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [
          motion: [type: :trigger, courses: [{:pilot, first_course}, {:pilot, second_course}]]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, first_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "moving",
                   "progress" => %{"cycle" => 1, "step_index" => 0, "remaining_ms" => 500}
                 }
               },
               socket,
               sampled_at
             )

    assert first_reply.pending

    assert {:halt, second_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 2,
                 "preceding_course" => %{
                   "id" => "unrelated-course",
                   "progress" => %{"cycle" => 99, "step_index" => 0, "remaining_ms" => 0}
                 }
               },
               socket,
               sampled_at
             )

    assert second_reply.accepted
    refute Map.get(second_reply, :pending, false)

    actor = socket.private.lush_view.actors["pilot"]

    assert actor.active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-2"

    assert actor.active_course.origin.x == 0
    assert actor.attributes.x.value == 0
    refute actor.pending_action_course

    snapshot =
      Phoenix.LiveView.Utils.get_push_events(socket)
      |> List.last()
      |> Enum.at(1)

    assert snapshot.furthest_progress_winner == "server"
  end

  test "a newer valid checkpoint queues while the prior course catches up" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "moving",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(1), milliseconds(1_000))]
    }

    first_course = %{
      id: "first",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(5), milliseconds(500))]
    }

    second_course = %{
      id: "second",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(500))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [
          motion: [type: :trigger, courses: [{:pilot, first_course}, {:pilot, second_course}]]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, first_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "moving",
                   "progress" => %{"cycle" => 1, "step_index" => 0, "remaining_ms" => 500}
                 }
               },
               socket,
               sampled_at
             )

    assert first_reply.pending

    assert {:halt, second_reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 2,
                 "preceding_course" => %{
                   "id" => "#{socket.private.lush_view.controls.motion.course_id_prefix}-1",
                   "progress" => %{"cycle" => 0, "step_index" => 0, "remaining_ms" => 250}
                 }
               },
               socket,
               sampled_at
             )

    assert second_reply.pending

    socket =
      Enum.reduce(1..4, socket, fn _, socket -> ActorRuntime.advance(socket, sampled_at) end)

    actor = socket.private.lush_view.actors["pilot"]

    assert actor.active_course.id ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-2"

    assert_in_delta actor.active_course.origin.x, 4.0, 0.0001
    assert actor.attributes.x.value == 4.0
    refute actor.pending_action_course
  end

  test "furthest progress orders cycle and step before remaining step time" do
    assert ActionCourse.compare_progress(
             %{cycle: 1, step_index: 0, remaining_ms: 900},
             %{cycle: 0, step_index: 99, remaining_ms: 0}
           ) == :ahead

    assert ActionCourse.compare_progress(
             %{cycle: 0, step_index: 2, remaining_ms: 900},
             %{cycle: 0, step_index: 1, remaining_ms: 0}
           ) == :ahead

    assert ActionCourse.compare_progress(
             %{cycle: 0, step_index: 1, remaining_ms: 799},
             %{cycle: 0, step_index: 1, remaining_ms: 800}
           ) == :ahead

    assert ActionCourse.compare_progress(
             %{"cycle" => 0, "step_index" => 1, "remaining_ms" => 800},
             %{cycle: 0, step_index: 1, remaining_ms: 800}
           ) == :same

    assert ActionCourse.compare_progress(
             %{cycle: 0, step_index: 1, remaining_ms: -1},
             %{cycle: 0, step_index: 1, remaining_ms: 800}
           ) == :incomparable
  end

  test "furthest-progress accepts valid behind checkpoints and rejects malformed cursors" do
    moving_course = %{
      id: "shared-cycle",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, flat_rate(10), milliseconds(1_000))]
    }

    stop_course = %{
      id: "hold",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    checkpoints = [
      {%{
         "id" => "shared-cycle",
         "progress" => %{"cycle" => 0, "step_index" => 0, "remaining_ms" => 950}
       }, true},
      {%{
         "id" => "stale-course",
         "progress" => %{"cycle" => 3, "step_index" => 0, "remaining_ms" => 0}
       }, false},
      {%{
         "id" => "shared-cycle",
         "progress" => %{"cycle" => 3, "step_index" => 0, "remaining_ms" => -1}
       }, false},
      {%{
         "id" => "shared-cycle",
         "progress" => %{"cycle" => 0, "step_index" => 9, "remaining_ms" => 0}
       }, false},
      {%{
         "id" => "shared-cycle",
         "progress" => %{
           "cycle" => 9_007_199_254_740_992,
           "step_index" => 0,
           "remaining_ms" => 0
         }
       }, false}
    ]

    for {preceding_course, accepted?} <- checkpoints do
      socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

      socket =
        LushView.lush(socket,
          actors: [
            pilot: [
              attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
              initial_course: moving_course,
              reconciliation: %{policy: :furthest_progress}
            ]
          ],
          controls: [motion: [type: :trigger, courses: [{:pilot, stop_course}]]]
        )

      sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

      assert {:halt, reply, socket} =
               handle_event_at(
                 "lush:control_trigger",
                 %{
                   "control" => "motion",
                   "input_index" => 1,
                   "preceding_course" => preceding_course
                 },
                 socket,
                 sampled_at + 100
               )

      assert reply.accepted == accepted?

      if accepted? do
        assert socket.private.lush_view.actors["pilot"].active_course.origin == %{x: 1.0}
        assert socket.private.lush_view.actors["pilot"].attributes.x.value == 1.0
      else
        assert reply.reason == :invalid_course_progress
        assert socket.private.lush_view.actors["pilot"].active_course.id == "shared-cycle"
      end
    end
  end

  test "furthest-progress marks a server-selected endpoint for browser adoption" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    moving_course = %{
      id: "moving",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, flat_rate(10), milliseconds(1_000))]
    }

    hold_course = %{
      id: "hold",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(1))]
    }

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}},
            initial_course: moving_course,
            reconciliation: %{policy: :furthest_progress}
          ]
        ],
        controls: [motion: [type: :trigger, courses: [{:pilot, hold_course}]]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at
    _initial_pushes = Phoenix.LiveView.Utils.get_push_events(socket)

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "motion",
                 "input_index" => 1,
                 "preceding_course" => %{
                   "id" => "moving",
                   "progress" => %{"cycle" => 0, "step_index" => 0, "remaining_ms" => 950},
                   "values" => %{"x" => 0.5},
                   "change_rates" => %{"x" => 10}
                 }
               },
               socket,
               sampled_at + 100
             )

    assert reply.accepted

    snapshot =
      socket
      |> Phoenix.LiveView.Utils.get_push_events()
      |> List.last()
      |> Enum.at(1)

    assert snapshot.furthest_progress_winner == "server"

    assert snapshot.course["id"] ==
             "#{socket.private.lush_view.controls.motion.course_id_prefix}-1"
  end

  test "course progress uses the resolved step completion time" do
    course = %{
      steps: [%{completion: :any}],
      progress: %{
        cycle: 2,
        step_index: 0,
        step_elapsed_ms: 100,
        resolved_actions: [
          %{group: :first, duration_ms: 1_000},
          %{group: :second, duration_ms: 500}
        ]
      }
    }

    assert ActionCourse.progress(course) == %{
             cycle: 2,
             step_index: 0,
             remaining_ms: 400
           }
  end

  test "client course progress must be representable and in the configured course range" do
    repeating_course = %{repeat: true, steps: [%{}]}
    finite_course = %{repeat: false, steps: [%{}]}

    assert ActionCourse.valid_progress?(repeating_course, %{
             cycle: 4,
             step_index: 0,
             remaining_ms: 10
           })

    refute ActionCourse.valid_progress?(repeating_course, %{
             cycle: 0,
             step_index: 1,
             remaining_ms: 10
           })

    refute ActionCourse.valid_progress?(finite_course, %{
             cycle: 1,
             step_index: 0,
             remaining_ms: 10
           })

    refute ActionCourse.valid_progress?(repeating_course, %{
             cycle: 9_007_199_254_740_992,
             step_index: 0,
             remaining_ms: 10
           })
  end

  test "mousemove target control starts a bounded target course at configured attribute rates" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 10, change_rate_base: 20, boundaries: {0, 100}},
              y: %{value: 10, change_rate_base: 10, boundaries: {0, 50}}
            },
            vectors: [position: {:x, :y}]
          ]
        ],
        controls: [
          pointer: [type: :mousemove, mode: :target, inputs: [{:pilot, :vector, :position}]]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    [
      ["lush:actor_runtime_initialized", %{session: _}],
      ["lush:actor_snapshot", snapshot]
    ] = Phoenix.LiveView.Utils.get_push_events(socket)

    control = snapshot.controls["pointer"]
    assert control.type == "mousemove"
    assert control.mode == "target"
    assert control.input_index == 0
    assert is_binary(control.course_id_prefix)

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_pointer",
               %{"control" => "pointer", "input_index" => 1, "point" => [80, 99]},
               socket,
               sampled_at
             )

    assert reply.accepted
    course = socket.private.lush_view.actors["pilot"].active_course
    assert course.id == "#{control.course_id_prefix}-1"
    assert course.origin == %{x: 10, y: 10}

    distance = :math.sqrt(70 * 70 + 40 * 40)
    socket = ActorRuntime.advance(socket, sampled_at + 1)
    started = socket.private.lush_view.actors["pilot"]
    assert_in_delta started.attributes.x.change_rate, 20 * 70 / distance, 1.0e-10
    assert_in_delta started.attributes.y.change_rate, 10 * 40 / distance, 1.0e-10

    socket = ActorRuntime.advance(socket, sampled_at + 1_000)
    actor = socket.private.lush_view.actors["pilot"]
    assert_in_delta actor.attributes.x.value, 10 + 20 * 70 / distance * 1.0, 1.0e-10
    assert_in_delta actor.attributes.y.value, 10 + 10 * 40 / distance * 1.0, 1.0e-10

    socket = ActorRuntime.advance(socket, sampled_at + 5_000)
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.attributes.x.value == 80
    assert_in_delta actor.attributes.y.value, 10 + 10 * 40 / distance * 5.0, 1.0e-10

    socket = ActorRuntime.advance(socket, sampled_at + 9_000)
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.attributes.x.value == 80
    assert actor.attributes.y.value == 50
    assert actor.active_course_completed?
    assert actor.active_course.progress.completed?
  end

  test "mousemove displacement applies scene deltas within boundaries and invalidates the active course" do
    socket = %Phoenix.LiveView.Socket{transport_pid: self(), assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 90, change_rate_base: 20, boundaries: {0, 100}},
              y: %{value: 5, change_rate_base: 10, boundaries: {-10, 10}}
            },
            vectors: [position: {:x, :y}]
          ]
        ],
        controls: [
          pointer: [
            type: :mousemove,
            mode: :displacement,
            inputs: [{:pilot, :vector, :position}]
          ]
        ]
      )

    [
      ["lush:actor_runtime_initialized", %{session: _}],
      ["lush:actor_snapshot", snapshot]
    ] = Phoenix.LiveView.Utils.get_push_events(socket)

    pointer_control = snapshot.controls["pointer"]
    assert pointer_control.mode == "displacement"
    assert pointer_control.input_index == 0
    assert is_binary(pointer_control.course_id_prefix)

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               :pilot,
               %{
                 id: "active-before-pointer",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, target(0), base_rate(1))]
               },
               sampled_at
             )

    assert {:halt, reply, socket} =
             handle_event_at(
               "lush:control_pointer",
               %{"control" => "pointer", "input_index" => 1, "delta" => [50, -30]},
               socket,
               sampled_at + 1_000
             )

    assert reply.accepted
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.attributes.x.value == 100
    assert actor.attributes.y.value == -10
    assert is_nil(actor.active_course)
    assert actor.active_course_completed?
    assert actor.attributes.x.change_rate == 0
    assert actor.attributes.y.change_rate == 0
  end

  test "pointer controls reject malformed inputs without consuming the sequence index" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}

    socket =
      LushView.lush(socket,
        actors: [
          pilot: [
            attributes: %{
              x: %{value: 0, change_rate_base: 10, boundaries: {0, 100}},
              y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
            },
            vectors: [position: {:x, :y}]
          ]
        ],
        controls: [
          pointer: [type: :mousemove, mode: :target, inputs: [{:pilot, :vector, :position}]]
        ]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, rejected, socket} =
             handle_event_at(
               "lush:control_pointer",
               %{"control" => "pointer", "input_index" => 1, "delta" => [1, 1]},
               socket,
               sampled_at
             )

    refute rejected.accepted
    assert rejected.reason == :invalid_pointer_coordinates

    assert {:halt, accepted, socket} =
             handle_event_at(
               "lush:control_pointer",
               %{"control" => "pointer", "input_index" => 1, "point" => [20, 30]},
               socket,
               sampled_at
             )

    assert accepted.accepted

    assert {:halt, stale, unchanged} =
             handle_event_at(
               "lush:control_pointer",
               %{"control" => "pointer", "input_index" => 1, "point" => [40, 50]},
               socket,
               sampled_at
             )

    refute stale.accepted
    assert stale.reason == :stale_input_index

    assert unchanged.private.lush_view.actors["pilot"].active_course.id ==
             socket.private.lush_view.actors["pilot"].active_course.id
  end

  test "control inputs validate bindings and derive normalized rates from configured bases" do
    socket =
      controlled_actor_socket(
        %{
          x: %{value: 0, change_rate_base: 20, boundaries: {0, 100}},
          y: %{value: 0, change_rate_base: 10, boundaries: {0, 100}}
        },
        [direction: {:x, :y}],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 0.5},
               sampled_at + 100
             )

    actor = socket.private.lush_view.actors["pilot"]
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
        [direction: {:x, :y}],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 0.5, y: 0},
               sampled_at
             )

    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == 10
    assert socket.private.lush_view.actors["pilot"].attributes.y.change_rate == 0

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 3, y: 4},
               sampled_at
             )

    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == 12
    assert socket.private.lush_view.actors["pilot"].attributes.y.change_rate == 8
  end

  test "simultaneous control inputs add vector fractions before normalization" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 0, change_rate_base: 20}, y: %{value: 0, change_rate_base: 10}},
        [direction: {:x, :y}],
        first: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]],
        second: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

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

    assert_in_delta socket.private.lush_view.actors["pilot"].attributes.x.change_rate,
                    14.1421356,
                    0.0001

    assert_in_delta socket.private.lush_view.actors["pilot"].attributes.y.change_rate,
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

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.opacity.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :fade,
               {:pilot, :attribute, :opacity},
               -0.25,
               sampled_at
             )

    assert socket.private.lush_view.actors["pilot"].attributes.opacity.change_rate == 0

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :fade,
               {:pilot, :attribute, :opacity},
               0.25,
               sampled_at
             )

    assert socket.private.lush_view.actors["pilot"].attributes.opacity.change_rate == 0.25
  end

  test "disabled control rejects new inputs atomically and leaves active runtime behavior intact" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 20, change_rate_base: 10}},
        [direction: {:x}],
        move: [type: :keyboard, enabled: false, inputs: [{:pilot, :vector, :direction}]]
      )

    actor = socket.private.lush_view.actors["pilot"]

    {:ok, active_course} =
      ActionCourse.start_course(
        %{
          id: "course-1",
          steps: [LushView.Actor.attr_move(:x, add(0), milliseconds(10_000))],
          repeat: false
        },
        actor.attributes,
        actor.attributes.x.sampled_at
      )

    actor =
      Map.put(actor, :active_course, active_course)

    socket = put_in(socket.private.lush_view.actors["pilot"], actor)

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
    assert socket.private.lush_view.actors["pilot"].active_course.id == "course-1"

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {:pilot, :vector, :direction},
               %{x: 1},
               actor.attributes.x.sampled_at + 100
             )

    assert socket.private.lush_view.actors["pilot"].attributes.x.change_rate == 10
    assert socket.private.lush_view.actors["pilot"].active_course.id == "course-1"
  end

  test "control input rejects unknown or unbound targets without changing the socket" do
    socket =
      controlled_actor_socket(
        %{x: %{value: 0, change_rate_base: 10}},
        [direction: {:x}],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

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
        [direction: {:x, :y}],
        move: [type: :keyboard, inputs: [{:pilot, :vector, :direction}]]
      )

    sampled_at = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:halt, %{accepted: true, actor: "pilot", sample: _}, socket} =
             handle_event_at(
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

    actor = socket.private.lush_view.actors["pilot"]
    assert actor.attributes.x.change_rate == 10
    assert actor.attributes.y.change_rate == 0
  end

  # Supply the same instance identity a browser receives in the initial snapshot.
  defp handle_event_at(event, params, socket, now) do
    runtime = socket.private.lush_view
    control_name = Map.get(params, "control")

    control =
      Enum.find_value(runtime.controls, fn {name, control} ->
        if to_string(name) == control_name, do: control
      end)

    actor =
      case event do
        "lush:actor_sample" ->
          Map.get(params, "actor")

        "lush:control_trigger" ->
          courses = Map.get(control || %{}, :courses, [])
          index = Map.get(params, "input_index")

          if is_integer(index) and index > 0 and courses != [] do
            elem(Enum.at(courses, rem(index - 1, length(courses))), 0)
          end

        "lush:control_pointer" ->
          case Map.get(control || %{}, :inputs, []) do
            [input | _] -> elem(input, 0)
            _ -> nil
          end
      end

    serial = get_in(runtime, [:actors, actor, :serial])
    ActorRuntime.handle_event_at(event, Map.put_new(params, "serial", serial), socket, now)
  end

  defp actor_socket(attributes, options \\ []) do
    options =
      Keyword.put_new(options, :vectors, all_attributes: List.to_tuple(Map.keys(attributes)))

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

  defp course_runtime_socket(options) do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}},
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    socket =
      if Keyword.get(options, :timer_hook?, false),
        do: ActorRuntime.attach(socket),
        else: socket

    course_steps =
      if Keyword.get(options, :pause_course?, false) do
        [
          LushView.Actor.attr_move(:x, add(0), milliseconds(10_000)),
          LushView.Actor.attr_move(:x, add(100), milliseconds(1_000))
        ]
      else
        [LushView.Actor.attr_move(:x, add(100), milliseconds(1_000))]
      end

    actors = [
      pilot: [
        attributes: %{x: %{value: 0}},
        initial_course: %{
          id: "pilot-course",
          steps: course_steps,
          repeat: true
        }
      ]
    ]

    actors =
      if Keyword.get(options, :include_drone?, false) do
        actors ++
          [
            drone: [
              attributes: %{y: %{value: 0}},
              initial_course: %{
                id: "drone-course",
                steps: [LushView.Actor.attr_move(:y, add(100), milliseconds(1_000))],
                repeat: true
              }
            ]
          ]
      else
        actors
      end

    actors =
      if Keyword.get(options, :moving_actor?, false) do
        actors ++ [runner: [attributes: %{y: %{value: 0, change_rate: 100}}]]
      else
        actors
      end

    LushView.lush(socket, actors: actors)
  end

  defp fixture_attribute!("x"), do: :x
  defp fixture_attribute!("y"), do: :y
  defp fixture_attribute!("opacity"), do: :opacity
end
