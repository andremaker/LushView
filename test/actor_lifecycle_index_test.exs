defmodule LushView.ActorLifecycleIndexTest do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
  use ExUnit.Case, async: true

  alias LushView.ActorRuntime

  @control_names for n <- 1..64, do: :"test_control_#{n}"

  defp serial_counter(serial),
    do: serial |> String.split(":") |> List.last() |> String.to_integer()

  defp socket do
    course = %{
      id: "move",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
    }

    LushView.lush(
      %Phoenix.LiveView.Socket{
        id: "lifecycle-view",
        transport_pid: self(),
        assigns: %{__changed__: %{}}
      },
      actors: [
        pilot: [attributes: %{x: %{value: 0}}],
        drone: [attributes: %{x: %{value: 0}}],
        spare: [attributes: %{x: %{value: 0}}]
      ],
      controls: [
        shared: [type: :keyboard, inputs: [{:pilot, :attribute, :x}, {:drone, :attribute, :x}]],
        solo: [type: :keyboard, inputs: [{:spare, :attribute, :x}]],
        launch: [type: :trigger, courses: [{:pilot, course}, {:drone, course}]]
      ]
    )
  end

  defp assert_indexes(socket) do
    runtime = socket.private.lush_view

    expected_controls =
      Enum.reduce(runtime.controls, %{}, fn {name, control}, index ->
        owners =
          Enum.map(Map.get(control, :inputs, []), &elem(&1, 0)) ++
            Enum.map(Map.get(control, :courses, []), &elem(&1, 0))

        Enum.reduce(owners, index, fn owner, acc ->
          Map.update(acc, owner, MapSet.new([name]), &MapSet.put(&1, name))
        end)
      end)

    expected_contributions =
      Enum.reduce(runtime.control_contributions, %{}, fn {key, _}, index ->
        {_, owner, _, _} = key
        Map.update(index, owner, MapSet.new([key]), &MapSet.put(&1, key))
      end)

    assert runtime.actor_control_index == expected_controls
    assert runtime.actor_contribution_index == expected_contributions
  end

  test "creation is ordered and versioned without retaining per-id history" do
    socket = socket()

    assert [["lush:actor_runtime_initialized", %{}] | snapshots] =
             Phoenix.LiveView.Utils.get_push_events(socket)

    assert length(snapshots) == 3

    serials =
      for ["lush:actor_snapshot", %{created: true, serial: serial}] <- snapshots, do: serial

    assert length(Enum.uniq(serials)) == 3
    assert Enum.map(serials, &serial_counter/1) == [1, 2, 3]
    assert Enum.all?(serials, &LushView.ActorSerial.valid?/1)

    socket = put_in(socket.private.live_temp, %{push_events: []})
    {:ok, socket} = LushView.create_actor(socket, "first", attributes: %{x: %{value: 1}})
    {:ok, socket} = LushView.create_actor(socket, "second", attributes: %{x: %{value: 2}})
    {:ok, socket} = LushView.destroy_actor(socket, "first")
    {:ok, socket} = LushView.create_actor(socket, "first", attributes: %{x: %{value: 3}})

    first = socket.private.lush_view.actors["first"].serial
    second = socket.private.lush_view.actors["second"].serial
    assert serial_counter(first) == 6
    assert serial_counter(second) == 5
    refute Map.has_key?(socket.private.lush_view, :actor_generations)

    events = Phoenix.LiveView.Utils.get_push_events(socket)

    assert Enum.any?(
             events,
             &match?(
               ["lush:actor_snapshot", %{actor: "first", serial: ^first, created: true}],
               &1
             )
           )

    assert Enum.any?(
             events,
             &match?(
               ["lush:actor_snapshot", %{actor: "second", serial: ^second, created: true}],
               &1
             )
           )

    socket = put_in(socket.private.live_temp, %{push_events: []})
    now = socket.private.lush_view.actors["first"].attributes.x.sampled_at

    {:ok, socket} =
      LushView.set_action_course(
        socket,
        "first",
        %{
          id: "move",
          repeat: false,
          steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
        },
        now
      )

    assert Enum.any?(Phoenix.LiveView.Utils.get_push_events(socket), fn
             ["lush:actor_snapshot", %{actor: "first", serial: ^first} = snapshot] ->
               not Map.has_key?(snapshot, :created)

             _ ->
               false
           end)

    socket =
      Enum.reduce(1..100, socket, fn n, acc ->
        id = "temporary/" <> Integer.to_string(n)
        {:ok, acc} = LushView.create_actor(acc, id, attributes: %{x: %{value: n}})
        {:ok, acc} = LushView.destroy_actor(acc, id)
        acc
      end)

    refute Map.has_key?(socket.private.lush_view, :actor_generations)
    assert map_size(socket.private.lush_view.actors) == 5
    assert_indexes(socket)
  end

  test "lifecycle pushes are scoped to their LiveView" do
    socket = socket()
    socket = put_in(socket.private.live_temp, %{push_events: []})
    {:ok, socket} = LushView.create_actor(socket, "dynamic", attributes: %{x: %{value: 1}})
    {:ok, socket} = LushView.destroy_actor(socket, "pilot")

    events = Phoenix.LiveView.Utils.get_push_events(socket)
    assert Enum.any?(events, &match?(["lush:actor_snapshot", _], &1))
    assert Enum.any?(events, &match?(["lush:actor_controls", _], &1))
    assert Enum.any?(events, &match?(["lush:actor_removed", _], &1))
    assert Enum.all?(events, fn [_event, payload] -> payload.view_id == "lifecycle-view" end)

    assert [["lush:actor_runtime_initialized", %{view_id: "lifecycle-view"}] | _] =
             Phoenix.LiveView.Utils.get_push_events(socket())
  end

  test "destroying the last moving actor stops the timer while idle actors remain" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}},
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    socket = ActorRuntime.attach(socket)

    socket =
      LushView.lush(socket,
        actors: [
          idle: [attributes: %{x: %{value: 0}}],
          moving: [attributes: %{x: %{value: 0, change_rate: 1}}]
        ]
      )

    timer = socket.private.lush_view.actor_tick_timer
    assert is_integer(Process.read_timer(timer))
    {:ok, socket} = LushView.destroy_actor(socket, "moving")
    assert Map.has_key?(socket.private.lush_view.actors, "idle")
    refute socket.private.lush_view.actor_tick_scheduled?
    assert Process.read_timer(timer) == false
  end

  defp collect_control_visits(calls) do
    receive do
      {:trace, _, :call, {ActorRuntime, :control_actor_names, [control]}} ->
        collect_control_visits([control | calls])

      {:collect, caller} ->
        send(caller, {:control_visits, Enum.reverse(calls)})
    end
  end

  test "destroying an actor visits only its own controls" do
    ids = for n <- 1..64, do: "entity/#{n}"
    actors = Enum.map(["unbound" | ids], &{&1, [attributes: %{x: %{value: 0}}]})

    controls =
      Enum.zip(@control_names, ids)
      |> Enum.map(fn {name, id} ->
        {name, [type: :keyboard, inputs: [{id, :attribute, :x}]]}
      end)

    socket =
      LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: actors,
        controls: controls
      )

    trace_target = {ActorRuntime, :control_actor_names, 1}
    assert :erlang.trace_pattern(trace_target, true, [:local]) == 1
    tracer = spawn(fn -> collect_control_visits([]) end)
    :erlang.trace(self(), true, [:call, {:tracer, tracer}])

    try do
      {:ok, socket} = LushView.destroy_actor(socket, "unbound")
      {:ok, _socket} = LushView.destroy_actor(socket, "entity/1")
      delivered = :erlang.trace_delivered(self())
      assert_receive {:trace_delivered, _, ^delivered}
      send(tracer, {:collect, self()})
      assert_receive {:control_visits, [control]}
      assert control.inputs == [{"entity/1", :attribute, :x}]
    after
      :erlang.trace(self(), false, [:call])
      :erlang.trace_pattern(trace_target, false, [:local])
      Process.exit(tracer, :kill)
    end
  end

  test "shared controls and contributions stay indexed through updates and destruction" do
    socket = socket()
    assert_indexes(socket)
    now = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    {:ok, socket} =
      ActorRuntime.apply_control_input(socket, :shared, {"pilot", :attribute, :x}, 1, now)

    {:ok, socket} =
      ActorRuntime.apply_control_input(socket, :shared, {"drone", :attribute, :x}, 2, now)

    {:ok, socket} =
      ActorRuntime.apply_control_input(socket, :solo, {"spare", :attribute, :x}, 3, now)

    {:ok, socket} =
      ActorRuntime.apply_control_input(socket, :shared, {"drone", :attribute, :x}, 4, now)

    {:ok, socket} = ActorRuntime.set_control_enabled(socket, :shared, false)
    assert_indexes(socket)

    {:ok, socket} = LushView.destroy_actor(socket, "pilot")
    assert_indexes(socket)
    assert socket.private.lush_view.controls.shared.inputs == [{"drone", :attribute, :x}]
    assert [{"drone", _}] = socket.private.lush_view.controls.launch.courses

    assert socket.private.lush_view.control_contributions[{:shared, "drone", :attribute, :x}].change_rate ==
             4

    assert socket.private.lush_view.control_contributions[{:solo, "spare", :attribute, :x}].change_rate ==
             3

    {:ok, socket} = LushView.create_actor(socket, "pilot", attributes: %{x: %{value: 0}})
    {:ok, socket} = ActorRuntime.set_control_enabled(socket, :shared, true)
    assert_indexes(socket)

    assert {:error, :unbound_control_input, ^socket} =
             ActorRuntime.apply_control_input(socket, :shared, {"pilot", :attribute, :x}, 1, now)

    {:ok, socket} = LushView.destroy_actor(socket, "drone")
    {:ok, socket} = LushView.destroy_actor(socket, "spare")
    assert_indexes(socket)
    assert socket.private.lush_view.actor_control_index == %{}
    assert socket.private.lush_view.actor_contribution_index == %{}
    assert socket.private.lush_view.control_contributions == %{}
  end

  test "enabling a shared control publishes control updates for each affected actor" do
    socket = socket()
    socket = put_in(socket.private.live_temp, %{push_events: []})

    assert {:ok, socket} = ActorRuntime.set_control_enabled(socket, :shared, false)

    updates =
      for ["lush:actor_controls", %{actor: actor, controls: controls}] <-
            Phoenix.LiveView.Utils.get_push_events(socket),
          into: %{},
          do: {actor, controls["shared"].enabled}

    assert updates == %{"pilot" => false, "drone" => false}
  end
end
