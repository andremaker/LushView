defmodule LushView.MotionVectorTest do
  use ExUnit.Case, async: true

  alias LushView.MotionVector

  test "BEAM vector projection matches the shared pixel fixtures" do
    Path.join(__DIR__, "fixtures/motion_vector_parity.json")
    |> File.read!()
    |> JSON.decode!()
    |> Enum.each(fn fixture ->
      actual =
        MotionVector.project_px(
          fixture["origin"],
          fixture["velocity"],
          fixture["elapsed_ms"],
          fixture["maximum_ms"]
        )

      assert_vector_close(actual, fixture["expected"], fixture["name"])
    end)
  end

  test "bounded advancement clamps position and preserves velocity" do
    assert MotionVector.advance_bounded_px(350, 200, 100, 40, 360) == {360, 200}
    assert MotionVector.advance_bounded_px(50, -200, 100, 40, 360) == {40, -200}
    assert MotionVector.advance_bounded_px(150, 20, -100, 150, 150) == {150, 20}
  end

  test "keyboard vector browser hook handles configurable keys and key release" do
    node = System.find_executable("node")
    assert node, "Node.js is required for the browser keyboard harness"

    script = Path.join(__DIR__, "browser/lush_keyboard_vectors.mjs")
    {output, status} = System.cmd(node, [script], stderr_to_stdout: true)
    assert status == 0, output
    assert output =~ "local previews, release handling, and missing-target isolation passed"
  end

  test "browser runtime and deterministic animation-frame harness pass" do
    node = System.find_executable("node")
    assert node, "Node.js is required for the browser runtime regression harness"

    script = Path.join(__DIR__, "browser/lush_renderer.mjs")
    {output, status} = System.cmd(node, [script], stderr_to_stdout: true)
    assert status == 0, output
    assert output =~ "bounded extrapolation and vector parity checks passed"
  end

  defp assert_vector_close(actual, expected, message) do
    assert length(actual) == length(expected), message

    Enum.zip(actual, expected)
    |> Enum.each(fn {a, b} -> assert_in_delta(a, b, 1.0e-9, message) end)
  end
end
