defmodule LushView.ExtrapolationTest do
  use ExUnit.Case, async: true

  test "extrapolation is independently configured and published to the browser" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}
    socket = %{socket | transport_pid: self(), root_pid: self()}

    socket =
      LushView.lush(socket,
        actors: [
          remote: [
            attributes: %{x: %{value: 0}},
            reconciliation: :server_authoritative,
            correction: :smooth,
            extrapolation: %{max_ms: 100}
          ]
        ]
      )

    assert socket.assigns.lush.remote.__lush__.config.extrapolation == %{max_ms: 100}

    assert [["lush:actor_runtime_initialized", _], ["lush:actor_snapshot", snapshot]] =
             Phoenix.LiveView.Utils.get_push_events(socket)

    assert snapshot.extrapolation == %{max_ms: 100}
    assert snapshot.correction.mode == :smooth
  end

  test "invalid prediction horizons are rejected" do
    for config <- [%{}, %{max_ms: 0}, %{max_ms: -1}, %{max_ms: "100"}, %{max_ms: 100, other: 1}] do
      assert_raise ArgumentError, fn ->
        LushView.Actor.validate!(
          actors: [remote: [attributes: %{x: %{value: 0}}, extrapolation: config]]
        )
      end
    end
  end
end
