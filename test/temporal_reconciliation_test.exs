defmodule LushView.TemporalReconciliationTest do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
  use ExUnit.Case, async: true
  alias LushView.ActorRuntime

  defp socket(policy \\ %{policy: :client_responsive, snap_threshold: 0}) do
    config =
      LushView.Actor.validate!(
        actors: [
          pilot: [
            attributes: %{x: %{value: 0, change_rate: 10, change_rate_base: 10}},
            vectors: [position: {:x}],
            reconciliation: policy
          ]
        ],
        controls: [jump: [type: :custom, inputs: [{:pilot, :attribute, :x}]]]
      )

    ActorRuntime.initialize(
      %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
      Map.put(config, :assign_keys, %{"pilot" => :pilot}),
      :lush,
      0
    )
  end

  defp report(x, time, server_time) do
    %{
      sampled_at_ms: time,
      position_server_timestamp_ms: server_time,
      values: %{x: x},
      change_rates: %{x: 10}
    }
  end

  test "delayed identical trajectories preserve current state and divergence uses historical time" do
    for now <- [500, 750, 1000] do
      socket = ActorRuntime.advance(socket(), now)
      assert {:ok, updated} = ActorRuntime.reconcile(socket, :pilot, report(5, 500, 500), now)
      actor = updated.private.lush_view.actors["pilot"]
      assert actor.last_comparison.vectors.position.divergence == 0
      assert actor.targets == %{}
      assert actor.attributes.x.value == now / 100
    end

    socket = ActorRuntime.advance(socket(), 1000)
    assert {:ok, updated} = ActorRuntime.reconcile(socket, :pilot, report(1, 500, 500), 1000)
    actor = updated.private.lush_view.actors["pilot"]
    assert actor.last_comparison.vectors.position.divergence == 4
    assert actor.attributes.x.value == 10
    assert actor.targets.x == 6
  end

  test "client authority accepts valid states independently of disagreement" do
    socket = ActorRuntime.advance(socket(:client_authoritative), 1000)
    assert {:ok, updated} = ActorRuntime.reconcile(socket, :pilot, report(1, 500, 500), 1000)
    assert updated.private.lush_view.actors["pilot"].attributes.x.value == 6
  end

  test "missing history does not correct and duplicates do not correct" do
    socket = ActorRuntime.advance(socket(), 1000)
    assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, report(99, 900, -1), 1000)
    assert socket.private.lush_view.actors["pilot"].targets == %{}
    assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, report(5, 500, 500), 1000)
    assert socket.private.lush_view.actors["pilot"].last_received_sampled_at == 900
    assert socket.private.lush_view.actors["pilot"].last_compared_sampled_at == 500

    assert {:error, :stale_sample, _} =
             ActorRuntime.reconcile(socket, :pilot, report(99, 500, 500), 1000)
  end

  test "an age estimate alone cannot establish a comparison timestamp" do
    socket = ActorRuntime.advance(socket(), 1000)
    report = %{sampled_at_ms: 500, position_age_ms: 0, values: %{x: 99}, change_rates: %{x: 10}}
    assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, report, 1000)
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.last_compared_sampled_at == nil
    assert actor.targets == %{}
    assert actor.attributes.x.value == 10
  end

  test "thresholds preserve the historical divergence of persistent trajectories" do
    for {threshold, expected} <- [{5, %{}}, {3, %{x: 6}}] do
      socket =
        ActorRuntime.advance(
          socket(%{policy: :client_responsive, snap_threshold: threshold}),
          1000
        )

      assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, report(1, 500, 500), 1000)
      actor = socket.private.lush_view.actors["pilot"]
      assert actor.last_comparison.vectors.position.divergence == 4
      assert actor.targets == expected
      assert actor.attributes.x.value == 10
    end
  end

  test "a responsive policy considers divergence at receipt as well as at the sample time" do
    for policy <- [:client_responsive, :furthest_progress],
        {x, rate, historical, present, targets} <- [
          {1, 18, 4, 0, %{}},
          {1, 10, 4, 4, %{x: 6}},
          {5, 20, 0, 5, %{}},
          {3, 22, 2, 4, %{}}
        ] do
      socket =
        ActorRuntime.advance(
          socket(%{policy: policy, snap_threshold: 3}),
          1000
        )

      report = %{report(x, 500, 500) | change_rates: %{x: rate}}
      assert {:ok, socket} = ActorRuntime.reconcile(socket, :pilot, report, 1000)
      actor = socket.private.lush_view.actors["pilot"]
      assert actor.last_comparison.vectors.position.divergence == historical
      assert actor.last_comparison.present.vectors.position.divergence == present
      assert actor.targets == targets
      assert actor.attributes.x.value == 10
    end
  end

  test "receipt advances the local logical state before comparing it" do
    report = %{report(1, 500, 500) | change_rates: %{x: 18}}
    assert {:ok, socket} = ActorRuntime.reconcile(socket(), :pilot, report, 1000)
    actor = socket.private.lush_view.actors["pilot"]
    assert actor.last_comparison.vectors.position.divergence == 4
    assert actor.last_comparison.present.vectors.position.divergence == 0
    assert actor.attributes.x.value == 10
    assert actor.targets == %{}
  end

  test "historical course simulation leaves the live cursor and instantaneous steps alone" do
    socket = socket()

    assert {:ok, socket} =
             ActorRuntime.apply_control_input(
               socket,
               :jump,
               {:pilot, :attribute, :x},
               {:delta, 5},
               0
             )

    assert {:ok, socket} =
             ActorRuntime.set_action_course(
               socket,
               :pilot,
               %{
                 id: "course",
                 repeat: false,
                 steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1000))]
               },
               0
             )

    socket = ActorRuntime.advance(socket, 750)
    before = socket.private.lush_view.actors["pilot"]
    assert {:ok, updated} = ActorRuntime.reconcile(socket, :pilot, report(8, 500, 500), 750)
    actor = updated.private.lush_view.actors["pilot"]
    assert actor.attributes.x.value == before.attributes.x.value
    assert actor.active_course.progress == before.active_course.progress
    assert actor.last_comparison.vectors.position.divergence == 2
    assert actor.targets.x == 10.5
  end
end
