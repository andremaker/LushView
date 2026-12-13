defmodule LushView.ActionCourseTest do
  use ExUnit.Case, async: true

  alias LushView.ActionCourseOld, as: ActionCourse

  test "action course samples match the shared movement fixtures" do
    Path.join(__DIR__, "fixtures/action_course_parity.json")
    |> File.read!()
    |> JSON.decode!()
    |> Enum.each(fn fixture ->
      action_course = ActionCourse.new!(fixture["action_course"])

      Enum.each(fixture["samples"], fn expected ->
        sample = ActionCourse.sample(action_course, expected["at"])
        assert_vector_close(sample.position, expected["position"], fixture["name"])
        assert_vector_close(sample.velocity, expected["velocity"], fixture["name"])
        assert sample.completed? == expected["completed"], fixture["name"]
      end)
    end)
  end

  test "action course definition can be made from keyword options and serialized for the DOM" do
    action_course =
      ActionCourse.new!(
        id: "walk",
        started_at: 100,
        origin: [0, 0],
        actions: [%{to: [10, 0], duration_ms: 100}],
        repeat: false
      )

    assert ActionCourse.to_json_map(action_course) == %{
             "id" => "walk",
             "started_at" => 100,
             "origin" => [0, 0],
             "actions" => [%{"to" => [10, 0], "duration_ms" => 100}],
             "repeat" => false
           }
  end

  test "invalid repeating action courses and ramps are rejected" do
    base = %{
      id: "invalid",
      started_at: 0,
      origin: [0, 0],
      actions: [%{to: [10, 0], duration_ms: 100}],
      repeat: true
    }

    assert ActionCourse.new(base) == {:error, :repeating_action_course_must_be_closed}

    assert ActionCourse.new(%{base | actions: [%{to: [0, 0], duration_ms: 100, ramp_ms: 51}]}) ==
             {:error, :invalid_ramp}
  end

  defp assert_vector_close(actual, expected, message) do
    assert length(actual) == length(expected), message

    Enum.zip(actual, expected)
    |> Enum.each(fn {a, b} -> assert_in_delta(a, b, 1.0e-9, message) end)
  end
end
