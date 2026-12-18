defmodule LushView.Reconciliation do
  @moduledoc """
  Compares logical states at a common time and evaluates reconciliation policies.
  """

  @doc "Project a client position through the measured transit interval."
  @spec project_position([number()], [number()], number() | nil) :: [number()]
  def project_position([x, y], [velocity_x, velocity_y], elapsed_ms) do
    elapsed_seconds = max(elapsed_ms || 0, 0) / 1000
    [x + velocity_x * elapsed_seconds, y + velocity_y * elapsed_seconds]
  end

  @doc "Advance a server position toward its target at the given speed."
  @spec pursue_position([number()], [number()], number(), number()) :: [number()]
  def pursue_position([x, y], [target_x, target_y], speed, elapsed_ms) do
    delta_x = target_x - x
    delta_y = target_y - y
    distance = :math.sqrt(delta_x * delta_x + delta_y * delta_y)
    step = min(distance, max(speed, 0) * max(elapsed_ms, 0) / 1000)

    if distance <= 0.000001 or step >= distance do
      [target_x, target_y]
    else
      [x + delta_x / distance * step, y + delta_y / distance * step]
    end
  end

  @doc "Clamp a two-axis position to bounds reported with the movement state."
  def clamp_position([x, y], [bounds_x, bounds_y]) do
    [clamp_coordinate(x, bounds_x), clamp_coordinate(y, bounds_y)]
  end

  def clamp_position(position, _bounds), do: position

  @doc "Stop velocity components that point outward at reported bounds."
  def constrain_velocity([x, y], [velocity_x, velocity_y], [bounds_x, bounds_y]) do
    [constrain_component(x, velocity_x, bounds_x), constrain_component(y, velocity_y, bounds_y)]
  end

  def constrain_velocity(_position, velocity, _bounds), do: velocity

  defp clamp_coordinate(value, [minimum, maximum]) do
    min(max(value, minimum), maximum)
  end

  defp clamp_coordinate(value, _bounds), do: value

  defp constrain_component(value, velocity, [minimum, maximum]) do
    cond do
      value <= minimum and velocity < 0 -> 0
      value >= maximum and velocity > 0 -> 0
      true -> velocity
    end
  end

  defp constrain_component(_value, velocity, _bounds), do: velocity
  @doc "Compare matching logical attributes without applying a policy or tolerance."
  def compare(local, remote, vectors) do
    attributes =
      Map.new(remote, fn {name, value} -> {name, value - Map.fetch!(local, name)} end)

    results =
      Map.new(vectors, fn {name, members} ->
        delta =
          Map.new(members, fn member ->
            {member, Map.fetch!(remote, member) - Map.fetch!(local, member)}
          end)

        distance = delta |> Map.values() |> Enum.map(&(&1 * &1)) |> Enum.sum() |> :math.sqrt()

        {name,
         %{
           delta: delta,
           divergence: distance,
           different?: Enum.any?(delta, fn {_, d} -> d != 0 end)
         }}
      end)

    %{
      attributes: attributes,
      different?: Enum.any?(attributes, fn {_, d} -> d != 0 end),
      vectors: results
    }
  end

  @doc """
  Return policy decisions without changing either state.

  The comparison's top-level fields describe the sample time. Its optional
  `:present` comparison describes the projected remote and current local
  logical states. Older callers may provide only the sample-time comparison.
  """
  def evaluate(comparison, reconciliation, bases, options \\ []) do
    config = if is_map(reconciliation), do: reconciliation, else: %{}
    policy = Map.get(config, :policy, Map.get(config, "policy", reconciliation))

    explicit =
      Map.get(
        config,
        :snap_threshold,
        Map.get(
          config,
          :threshold,
          Map.get(config, "snap_threshold", Map.get(config, "threshold"))
        )
      )

    window =
      Map.get(
        config,
        :snap_window_ms,
        Map.get(
          config,
          "snap_window_ms",
          if(
            policy in [
              :client_responsive,
              :furthest_progress,
              "client_responsive",
              "furthest_progress"
            ],
            do: 500
          )
        )
      )

    remote_rates = Keyword.get(options, :remote_rates)
    present = Map.get(comparison, :present, comparison)

    Map.new(comparison.vectors, fn {name, result} ->
      current = Map.fetch!(present.vectors, name)

      threshold =
        cond do
          is_number(explicit) ->
            explicit

          is_map(explicit) ->
            Map.get(explicit, name, Map.get(explicit, to_string(name), 0))

          is_number(window) ->
            (result.delta
             |> Map.keys()
             |> Enum.map(&Map.get(bases, &1, 0))
             |> Enum.max(fn -> 0 end)) * window / 1000

          true ->
            0
        end

      action =
        cond do
          policy in [:client_authoritative, "client_authoritative"] ->
            :accept

          policy in [:server_authoritative, "server_authoritative"] ->
            :preserve

          policy in [:client_responsive, "client_responsive"] and is_map(remote_rates) and
              Enum.all?(Map.keys(result.delta), &(Map.get(remote_rates, &1, 0) == 0)) ->
            :settle

          result.divergence > threshold and current.divergence > threshold ->
            :correct

          true ->
            :preserve
        end

      {name, action}
    end)
  end
end
