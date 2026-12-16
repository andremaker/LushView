defmodule LushView.CorrectionModeTest do
  use ExUnit.Case, async: true

  test "actor correction is independent of reconciliation and sent to the browser" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}
    socket = %{socket | transport_pid: self(), root_pid: self()}

    socket =
      LushView.lush(socket,
        actors: [
          remote: [
            attributes: %{x: %{value: 0}},
            reconciliation: :server_authoritative,
            correction: %{mode: :smooth, time_constant_ms: 100}
          ]
        ]
      )

    assert socket.assigns.lush.remote.__lush__.config.correction ==
             %{mode: :smooth, time_constant_ms: 100}

    assert [["lush:actor_runtime_initialized", _], ["lush:actor_snapshot", snapshot]] =
             Phoenix.LiveView.Utils.get_push_events(socket)

    assert snapshot.reconciliation == :server_authoritative
    assert snapshot.correction == %{mode: :smooth, time_constant_ms: 100}
  end

  test "invalid correction modes and time constants are rejected" do
    for correction <- [%{mode: :unknown}, %{mode: :smooth, time_constant_ms: 0}] do
      assert_raise ArgumentError, fn ->
        LushView.Actor.validate!(
          actors: [remote: [attributes: %{x: %{value: 0}}, correction: correction]]
        )
      end
    end
  end

  test "static and dynamically created actors retain correction and extrapolation in snapshots" do
    socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}}
    socket = %{socket | transport_pid: self(), root_pid: self()}
    correction = %{mode: :smooth, time_constant_ms: 150}
    extrapolation = %{max_ms: 200}

    options = [
      attributes: %{x: %{value: 0}},
      reconciliation: :server_authoritative,
      correction: correction,
      extrapolation: extrapolation
    ]

    socket = LushView.lush(socket, actors: [initial: options])
    assert {:ok, socket} = LushView.create_actor(socket, "dynamic", options)

    for id <- ["initial", "dynamic"] do
      actor = socket.private.lush_view.actors[id]
      assert actor.correction == correction
      assert actor.extrapolation == extrapolation
    end

    snapshots =
      for ["lush:actor_snapshot", snapshot] <- Phoenix.LiveView.Utils.get_push_events(socket),
          do: snapshot

    assert Enum.any?(
             snapshots,
             &(&1.actor == "dynamic" and &1.correction == correction and
                 &1.extrapolation == extrapolation)
           )
  end
end
