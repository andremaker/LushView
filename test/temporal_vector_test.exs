defmodule LushView.TemporalVectorTest do
  use ExUnit.Case, async: true

  alias LushView.TemporalVector

  test "BEAM vector projection matches the shared pixel fixtures" do
    Path.join(__DIR__, "fixtures/temporal_vector_parity.json")
    |> File.read!()
    |> JSON.decode!()
    |> Enum.each(fn fixture ->
      actual =
        TemporalVector.project_px(
          fixture["origin"],
          fixture["velocity"],
          fixture["elapsed_ms"],
          fixture["maximum_ms"]
        )

      assert_vector_close(actual, fixture["expected"], fixture["name"])
    end)
  end

  test "horizontal motion reflects at the shared pixel walls" do
    Path.join(__DIR__, "fixtures/temporal_bounce_parity.json")
    |> File.read!()
    |> JSON.decode!()
    |> Enum.each(fn fixture ->
      {actual_x, actual_velocity} =
        TemporalVector.advance_horizontal_px(
          fixture["origin_x_px"],
          fixture["velocity_x_px_per_second"],
          fixture["elapsed_ms"],
          fixture["minimum_x_px"],
          fixture["maximum_x_px"]
        )

      assert_in_delta actual_x, fixture["expected_x_px"], 1.0e-9, fixture["name"]

      assert_in_delta actual_velocity,
                      fixture["expected_velocity_x_px_per_second"],
                      1.0e-9,
                      fixture["name"]

      assert actual_x >= fixture["minimum_x_px"] and actual_x <= fixture["maximum_x_px"]
    end)
  end

  test "browser runtime and deterministic animation-frame harness pass" do
    node = System.find_executable("node")
    assert node, "Node.js is required for the browser runtime regression harness"

    script = Path.join(__DIR__, "browser/liveview_temporal.mjs")
    {output, status} = System.cmd(node, [script], stderr_to_stdout: true)
    assert status == 0, output
    assert output =~ "reflected wall prediction, and vector parity checks passed"
  end

  defp assert_vector_close(actual, expected, message) do
    assert length(actual) == length(expected), message

    Enum.zip(actual, expected)
    |> Enum.each(fn {a, b} -> assert_in_delta(a, b, 1.0e-9, message) end)
  end
end
