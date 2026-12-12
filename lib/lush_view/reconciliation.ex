defmodule LushView.Reconciliation do
  @moduledoc """
  Projects client logical positions and advances server positions toward them.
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
end
