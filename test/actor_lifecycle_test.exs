defmodule LushView.ActorLifecycleTest.Template do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
  use Phoenix.Component
  import Phoenix.LiveView.Helpers, except: [sigil_L: 2], warn: false
  import LushView, only: [sigil_L: 2]

  def render(assigns), do: ~L"<circle cx={@scene[@actor].x} />"
end

defmodule LushView.ActorLifecycleTest do
  use ExUnit.Case, async: true

  alias LushView.ActorRuntime
  import LushView.Actor, only: [add: 1, milliseconds: 1]
  import ExUnit.CaptureLog

  defp socket do
    LushView.lush(
      %Phoenix.LiveView.Socket{
        transport_pid: self(),
        assigns: %{__changed__: %{}, scene: %{label: "preserved"}}
      },
      [
        actors: [
          pilot: [attributes: %{x: %{value: 10, change_rate: 2}}],
          drone: [attributes: %{x: %{value: 20, change_rate: 3}}]
        ],
        controls: [
          shared: [type: :keyboard, inputs: [{:pilot, :attribute, :x}, {:drone, :attribute, :x}]]
        ]
      ],
      assign: :scene
    )
  end

  test "lifecycle is isolated and does not mark assigns as changed" do
    socket = socket()
    pilot = socket.private.lush_view.actors["pilot"]
    drone = socket.private.lush_view.actors["drone"]
    pilot_serial = pilot.serial
    socket = %{socket | assigns: %{socket.assigns | __changed__: %{}}}

    assert {:ok, socket} = LushView.create_actor(socket, "spark", attributes: %{x: %{value: 5}})
    assert socket.private.lush_view.actors["pilot"] == pilot
    assert socket.private.lush_view.actors["drone"] == drone
    assert socket.assigns.scene["spark"].x == 5
    assert socket.assigns.scene.label == "preserved"
    assert socket.assigns.__changed__ == %{}
    assert {:error, :actor_exists, ^socket} = LushView.create_actor(socket, "spark", [])

    assert {:ok, socket} = LushView.destroy_actor(socket, "pilot")
    refute Map.has_key?(socket.private.lush_view.actors, "pilot")
    refute Map.has_key?(socket.assigns.scene, :pilot)
    assert socket.private.lush_view.actors["drone"] == drone
    assert socket.private.lush_view.controls.shared.inputs == [{"drone", :attribute, :x}]
    assert socket.assigns.__changed__ == %{}

    assert Enum.any?(Phoenix.LiveView.Utils.get_push_events(socket), fn
             ["lush:actor_removed", %{actor: "pilot", serial: ^pilot_serial}] -> true
             _ -> false
           end)

    assert {:error, :unknown_actor, ^socket} = LushView.destroy_actor(socket, "pilot")
    assert {:ok, socket} = LushView.create_actor(socket, "pilot", attributes: %{x: %{value: 42}})
    refute socket.private.lush_view.actors["pilot"].serial == pilot_serial
    assert socket.assigns.scene["pilot"].x == 42
    assert socket.private.lush_view.actors["drone"] == drone
  end

  test "arbitrary string IDs work with controls and stale reports cannot affect replacements" do
    socket = socket()
    id = "player/" <> Integer.to_string(System.unique_integer([:positive]))
    assert {:ok, socket} = LushView.create_actor(socket, id, attributes: %{x: %{value: 1}})
    old_serial = socket.private.lush_view.actors[id].serial
    assert {:ok, socket} = LushView.destroy_actor(socket, id)
    assert {:ok, socket} = LushView.create_actor(socket, id, attributes: %{x: %{value: 2}})
    refute socket.private.lush_view.actors[id].serial == old_serial

    report = %{
      "actor" => id,
      "serial" => old_serial,
      "sampled_at_ms" => 10,
      "values" => %{"x" => 900},
      "change_rates" => %{"x" => 0}
    }

    assert {:halt, %{accepted: false}, ^socket} =
             ActorRuntime.handle_event_at("lush:actor_sample", report, socket, 100)
  end

  test "destroy releases only the removed actor's contributions and active course" do
    socket = socket()
    now = socket.private.lush_view.actors["pilot"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(socket, :shared, {"pilot", :attribute, :x}, 4, now)

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(socket, :shared, {"drone", :attribute, :x}, 6, now)

    course = %{
      id: "move",
      repeat: true,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
    }

    assert {:ok, socket} = LushView.set_action_course(socket, "pilot", course, now)
    drone = socket.private.lush_view.actors["drone"]
    socket = put_in(socket.private.live_temp, %{push_events: []})
    assert {:ok, socket} = LushView.destroy_actor(socket, "pilot")
    assert socket.private.lush_view.actors["drone"] == drone

    assert socket.private.lush_view.control_contributions == %{
             {:shared, "drone", :attribute, :x} => %{kind: :attribute, name: :x, change_rate: 6}
           }

    events = Phoenix.LiveView.Utils.get_push_events(socket)

    assert Enum.any?(events, fn
             [
               "lush:actor_controls",
               %{actor: "drone", controls: %{"shared" => %{inputs: [%{actor: "drone"}]}}}
             ] ->
               true

             _ ->
               false
           end)

    socket = ActorRuntime.advance(socket, now + 2000)
    refute Map.has_key?(socket.private.lush_view.actors, "pilot")
    refute Map.has_key?(socket.assigns.scene, :pilot)
  end

  test "a dynamic string actor is bound only when a template renders its assigns" do
    socket = socket()

    assert {:ok, socket} =
             LushView.create_actor(socket, "player/one", attributes: %{x: %{value: 12}})

    assigns = Map.merge(socket.assigns, %{actor: "player/one", __changed__: nil})

    html =
      LushView.ActorLifecycleTest.Template.render(assigns)
      |> Phoenix.HTML.Safe.to_iodata()
      |> IO.iodata_to_binary()

    assert html =~ ~s(cx="12")
    assert html =~ "data-lush-compositions="
    assert html =~ "&quot;actor&quot;:&quot;player/one&quot;"
    serial = socket.private.lush_view.actors["player/one"].serial
    assert html =~ serial
    attrs = LushView.actor_bindings(socket.assigns.scene["player/one"], %{x: "cx"})
    assert attrs["data-lush-actor"] == "player/one"
    assert attrs["data-lush-serial"] == serial

    composed =
      LushView.composed_bindings(socket.assigns.scene["player/one"], %{
        position: [{:actor, :x}, " ", {:actor, "other", :x, "0:aaaaaaaaaaaaaaaaaaaaaaaa:4"}]
      })

    assert JSON.decode!(composed["data-lush-compositions"])["position"] == [
             %{"actor" => "player/one", "attribute" => "x", "serial" => serial},
             " ",
             %{"actor" => "other", "attribute" => "x", "serial" => "0:aaaaaaaaaaaaaaaaaaaaaaaa:4"}
           ]
  end

  test "duplicate creation warns and leaves the entire socket unchanged" do
    socket = socket()

    log =
      capture_log(fn ->
        assert {:error, :actor_exists, ^socket} =
                 LushView.create_actor(socket, "pilot", attributes: %{x: %{value: 999}})
      end)

    assert log =~ ~s(rejected creation of actor "pilot")
    assert log =~ "already in use"
  end

  test "runtime restarts fence reports from the previous session" do
    first = socket()
    second = socket()
    old = first.private.lush_view.actors["pilot"].serial
    current = second.private.lush_view.actors["pilot"].serial
    refute old == current

    report = %{
      "actor" => "pilot",
      "serial" => old,
      "sampled_at_ms" => 10,
      "values" => %{"x" => 900},
      "change_rates" => %{"x" => 0}
    }

    assert {:halt, %{accepted: false}, ^second} =
             ActorRuntime.handle_event_at("lush:actor_sample", report, second, 100)
  end

  test "a control request must identify the target actor instance" do
    course = %{
      id: "move",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
    }

    socket =
      LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [pilot: [attributes: %{x: %{value: 0}}]],
        controls: [launch: [type: :trigger, courses: [{:pilot, course}]]]
      )

    serial = socket.private.lush_view.actors["pilot"].serial

    params = %{
      "control" => "launch",
      "input_index" => 1,
      "serial" => "0:aaaaaaaaaaaaaaaaaaaaaaaa:1"
    }

    assert {:halt, %{accepted: false, reason: :stale_actor}, ^socket} =
             ActorRuntime.handle_event_at("lush:control_trigger", params, socket, 1000)

    assert {:halt, %{accepted: true}, _} =
             ActorRuntime.handle_event_at(
               "lush:control_trigger",
               %{params | "serial" => serial},
               socket,
               1000
             )
  end

  test "actor churn keeps only active entries and a single allocation counter" do
    socket = LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}, actors: [])

    socket =
      Enum.reduce(1..1000, socket, fn n, socket ->
        id = "temporary/#{n}"
        {:ok, socket} = LushView.create_actor(socket, id, attributes: %{x: %{value: n}})
        {:ok, socket} = LushView.destroy_actor(socket, id)
        socket
      end)

    runtime = socket.private.lush_view
    assert runtime.actor_serial_counter == 1000
    assert runtime.actors == %{}
    assert runtime.actor_assign_keys == %{}
    assert runtime.actor_control_index == %{}
    assert runtime.actor_contribution_index == %{}
    assert MapSet.size(runtime.actor_tick_index) == 0
    refute Map.has_key?(runtime, :actor_generations)
  end

  test "the last moving actor releases the shared timer" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}},
      private: %{lifecycle: %Phoenix.LiveView.Lifecycle{}}
    }

    socket = ActorRuntime.attach(socket)

    socket =
      LushView.lush(socket,
        actors: [
          moving: [
            attributes: %{x: %{value: 0}},
            initial_course: %{
              id: "move",
              repeat: true,
              steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
            }
          ]
        ]
      )

    timer = socket.private.lush_view.actor_tick_timer
    assert is_integer(Process.read_timer(timer))
    assert {:ok, socket} = LushView.destroy_actor(socket, "moving")
    refute socket.private.lush_view.actor_tick_scheduled?
    assert is_nil(socket.private.lush_view.actor_tick_timer)
    assert Process.read_timer(timer) == false
  end

  test "server lifecycle matches the shared browser trace" do
    socket = LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}, actors: [])
    trace = "test/fixtures/actor_lifecycle_parity.json" |> File.read!() |> JSON.decode!()

    socket =
      Enum.reduce(trace, socket, fn step, socket ->
        id = step["actor"]

        result =
          case step["operation"] do
            "create" -> LushView.create_actor(socket, id, attributes: %{x: %{value: step["x"]}})
            "destroy" -> LushView.destroy_actor(socket, id)
          end

        case result do
          {:ok, next} ->
            assert step["accepted"]

            if step["operation"] == "create" do
              assert List.last(String.split(next.private.lush_view.actors[id].serial, ":")) ==
                       Integer.to_string(step["counter"])

              assert next.assigns.lush[id].x == step["x"]
            else
              refute Map.has_key?(next.private.lush_view.actors, id)
            end

            next

          {:error, _reason, ^socket} ->
            refute step["accepted"]
            socket
        end
      end)

    assert socket.assigns.lush["drone/2"].x == 20
    assert socket.assigns.lush["player/1"].x == 42
  end

  test "string IDs are accepted by controls, courses and reports" do
    socket =
      LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [{"entity/42", [attributes: %{x: %{value: 0}}]}],
        controls: [move: [type: :keyboard, inputs: [{"entity/42", :attribute, :x}]]]
      )

    now = socket.private.lush_view.actors["entity/42"].attributes.x.sampled_at

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :move,
               {"entity/42", :attribute, :x},
               10,
               now
             )

    assert {:ok, socket} =
             LushView.set_action_course(
               socket,
               "entity/42",
               %{
                 id: "rise",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, add(5), milliseconds(100))]
               },
               now
             )

    assert socket.private.lush_view.actors["entity/42"].active_course.id == "rise"

    assert {:halt, %{accepted: true}, _} =
             ActorRuntime.handle_event_at(
               "lush:actor_sample",
               %{
                 "actor" => "entity/42",
                 "serial" => socket.private.lush_view.actors["entity/42"].serial,
                 "sampled_at_ms" => 1,
                 "values" => %{"x" => 0},
                 "change_rates" => %{"x" => 10}
               },
               socket,
               now
             )
  end

  test "a delayed trigger cannot start another actor's course after a shared control changes" do
    course = %{
      id: "move",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
    }

    socket =
      LushView.lush(%Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [pilot: [attributes: %{x: %{value: 0}}], drone: [attributes: %{x: %{value: 0}}]],
        controls: [launch: [type: :trigger, courses: [{"pilot", course}, {"drone", course}]]]
      )

    now = socket.private.lush_view.actors["drone"].attributes.x.sampled_at
    drone = socket.private.lush_view.actors["drone"]
    assert {:ok, socket} = LushView.destroy_actor(socket, "pilot")

    assert {:halt, %{accepted: false, reason: :stale_control}, ^socket} =
             ActorRuntime.handle_event_at(
               "lush:control_trigger",
               %{"control" => "launch", "input_index" => 1},
               socket,
               now
             )

    assert socket.private.lush_view.actors["drone"] == drone

    assert {:halt, %{accepted: true, actor: "drone"}, socket} =
             ActorRuntime.handle_event_at(
               "lush:control_trigger",
               %{
                 "control" => "launch",
                 "input_index" => 1,
                 "revision" => 1,
                 "serial" => drone.serial
               },
               socket,
               now
             )

    assert socket.private.lush_view.actors["drone"].active_course
  end
end
