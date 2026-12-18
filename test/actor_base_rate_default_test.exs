defmodule LushView.ActorBaseRateDefaultTest do
  use ExUnit.Case, async: true

  alias LushView.Actor
  alias LushView.ActionCourse

  test "attributes inherit the global base rate unless explicitly configured" do
    options = [
      actors: [
        pilot: [
          attributes: %{x: %{value: 0}, y: %{value: 0, change_rate_base: 25}},
          vectors: [position: {:x, :y}]
        ]
      ]
    ]

    attributes = Actor.validate!(options).actors["pilot"].attributes
    assert attributes.x.change_rate_base == LushView.Config.default_change_rate_base()
    assert attributes.y.change_rate_base == 25

    action = Actor.attr_move(:x, Actor.base_rate(1), Actor.milliseconds(1000))
    {:ok, course} = ActionCourse.start_course(
      %{id: "move", steps: [action], repeat: false}, attributes, 0
    )
    result = ActionCourse.advance_course(course, %{x: 0, y: 0}, 500)
    assert result.values.x == LushView.Config.default_change_rate_base() / 2
  end
end
