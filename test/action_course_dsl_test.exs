defmodule LushView.ActionCourseDslTest do
  use ExUnit.Case, async: true

  alias LushView.ActionCourse
  alias LushView.ActorRuntime

  test "actions require exactly two distinct rate, amount, and time factors" do
    assert ActionCourse.action(:height, add: 40, milliseconds: 500) == %{
             __lush_action__: true,
             attribute: :height,
             factors: [add: 40, milliseconds: 500],
             options: []
           }

    assert_raise ArgumentError, "an action requires exactly two factor entries", fn ->
      ActionCourse.action(:height, add: 40)
    end

    assert_raise ArgumentError, "an action must specify two different factor categories", fn ->
      ActionCourse.action(:height, add: 40, target: 100)
    end
  end

  test "steps accept one action or a concurrent action group with completion options" do
    first = ActionCourse.action(:height, add: 40, milliseconds: 500)
    second = ActionCourse.action(:opacity, target: 0.5, milliseconds: 300)

    assert ActionCourse.step([first, second], completion: :any) == %{
             __lush_step__: true,
             actions: [first, second],
             completion: :any
           }
  end

  test "initial action courses use sequential steps and don't require a closed loop" do
    action = ActionCourse.action(:x, add: 10, milliseconds: 100)

    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{x: %{value: 0, boundaries: {0, 100}}},
            initial_course: %{id: "rise", steps: [action], repeat: true}
          ]
        ]
      )

    started_at = socket.private.lush_view.actors.circle.attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 250)
    assert socket.assigns.lush.circle.x == 25
  end

  test "runtime course advancement continues from the latest actor value" do
    attributes = %{x: %{value: 0, boundaries: {0, 100}}}

    {:ok, course} =
      ActionCourse.start_course(
        %{
          id: "incremental",
          steps: [ActionCourse.action(:x, add: 10, milliseconds: 1_000)],
          repeat: true
        },
        attributes,
        0
      )

    first = ActionCourse.advance_course(course, %{x: 0}, 500)
    second = ActionCourse.advance_course(first.course, %{x: 20}, 1_000)

    assert first.values.x == 5
    assert second.values.x == 25
    assert second.course.progress.sampled_at == 1_000

    delayed = ActionCourse.advance_course(course, %{x: 0}, 2_500)
    resumed = ActionCourse.advance_course(delayed.course, delayed.values, 3_000)

    assert delayed.values.x == 25
    assert delayed.course.progress.cycle == 2
    assert resumed.values.x == 30
  end

  test "a repeating zero-duration course is inert and does not schedule actor ticks" do
    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{x: %{value: 5}},
            initial_course: %{
              id: "zero-duration",
              steps: [ActionCourse.action(:x, add: 0, rate: 10)],
              repeat: true
            }
          ]
        ]
      )

    actor_runtime = socket.private.lush_view
    actor_state = actor_runtime.actors.circle
    sample = ActionCourse.sample_course(actor_state.active_course, 1_000)

    assert sample.values.x == 5
    assert sample.change_rates.x == 0
    assert sample.completed?
    assert actor_state.active_course_completed?
    refute Map.get(actor_runtime, :actor_tick_scheduled?, false)
  end

  test "concurrent actions progress together and respect each attribute boundary" do
    actions =
      ActionCourse.step([
        ActionCourse.action(:x, add: 20, milliseconds: 100),
        ActionCourse.action(:opacity, target: 0.5, milliseconds: 200)
      ])

    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{
              x: %{value: 0, boundaries: {0, 10}},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            initial_course: %{id: "mixed", steps: [actions], repeat: false}
          ]
        ]
      )

    started_at = socket.private.lush_view.actors.circle.attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 100)

    assert socket.assigns.lush.circle.x == 10
    assert_in_delta socket.assigns.lush.circle.opacity, 0.75, 0.0001
  end

  test "a step can advance when its first concurrent action completes" do
    definition = %{
      id: "staggered",
      steps: [
        ActionCourse.step(
          [
            ActionCourse.action(:x, add: 10, milliseconds: 100),
            ActionCourse.action(:opacity, add: -1, milliseconds: 200)
          ],
          completion: :any
        ),
        ActionCourse.action(:x, add: 10, milliseconds: 100)
      ],
      repeat: false
    }

    attributes = %{
      x: %{value: 0, boundaries: {0, 100}},
      opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 100)

    assert sample.values.x == 10
    assert_in_delta sample.values.opacity, 0.5, 0.0001
    assert sample.change_rates.opacity == 0
  end

  test "boundary policy can stop an action when it first becomes blocked" do
    attributes = %{x: %{value: 0, boundaries: {0, 10}}}

    stop_course = %{
      id: "stop-at-wall",
      steps: [
        ActionCourse.action(:x, [add: 20, milliseconds: 100], on_boundary: :stop_action)
      ],
      repeat: false
    }

    clamp_course = %{
      id: "clamp-at-wall",
      steps: [ActionCourse.action(:x, add: 20, milliseconds: 100)],
      repeat: false
    }

    {:ok, stop_course} = ActionCourse.start_course(stop_course, attributes, 0)
    {:ok, clamp_course} = ActionCourse.start_course(clamp_course, attributes, 0)

    stopped = ActionCourse.sample_course(stop_course, 75)
    clamped = ActionCourse.sample_course(clamp_course, 75)

    assert stopped.values.x == 10
    assert stopped.completed?
    assert clamped.values.x == 10
    refute clamped.completed?
  end

  test "base rate multipliers derive a course rate from the actor attribute config" do
    attributes = %{x: %{value: 0, change_rate_base: 20}}

    definition = %{
      id: "half-rate",
      steps: [ActionCourse.action(:x, base_rate: 0.5, milliseconds: 100)],
      repeat: false
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 50)
    assert sample.values.x == 0.5
    assert sample.change_rates.x == 10
  end
end
