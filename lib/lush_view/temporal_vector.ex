defmodule LushView.TemporalVector do
  @moduledoc """
  Pixel-vector projection and horizontal reflection helpers for timestamped motion.

  Position values use CSS/SVG pixels, velocity uses pixels per second, and
  elapsed-time arguments use milliseconds.
  """

  @doc "Projects a vector over an elapsed interval capped at `maximum_ms`."
  @spec project_px([number()], [number()], number(), number()) :: [float()]
  def project_px(origin_px, velocity_px_per_second, elapsed_ms, maximum_ms)
      when is_list(origin_px) and is_list(velocity_px_per_second) and
             length(origin_px) == length(velocity_px_per_second) and
             is_number(elapsed_ms) and is_number(maximum_ms) and maximum_ms >= 0 do
    elapsed_ms = elapsed_ms |> max(0) |> min(maximum_ms)
    elapsed_seconds = elapsed_ms / 1000

    Enum.zip(origin_px, velocity_px_per_second)
    |> Enum.map(fn {coordinate_px, speed_px_per_second} ->
      coordinate_px + speed_px_per_second * elapsed_seconds
    end)
  end

  @doc "Advances a horizontal pixel coordinate and reflects velocity at either bound."
  @spec advance_horizontal_px(number(), number(), number(), number(), number()) ::
          {float(), float()}
  def advance_horizontal_px(origin_px, velocity_px_per_second, elapsed_ms, minimum_px, maximum_px)
      when is_number(origin_px) and is_number(velocity_px_per_second) and is_number(elapsed_ms) and
             is_number(minimum_px) and is_number(maximum_px) and maximum_px > minimum_px do
    elapsed_seconds = max(elapsed_ms, 0) / 1000
    advance_horizontal(origin_px, velocity_px_per_second, elapsed_seconds, minimum_px, maximum_px)
  end

  @doc "Returns milliseconds until the next horizontal bound."
  @spec time_to_wall_ms(number(), number(), number(), number()) :: float()
  def time_to_wall_ms(position_px, velocity_px_per_second, minimum_px, maximum_px)
      when is_number(position_px) and is_number(velocity_px_per_second) and is_number(minimum_px) and
             is_number(maximum_px) and maximum_px > minimum_px do
    if velocity_px_per_second == 0 do
      0.0
    else
      distance_px =
        if velocity_px_per_second > 0,
          do: maximum_px - position_px,
          else: position_px - minimum_px

      max(distance_px, 0) / abs(velocity_px_per_second) * 1000
    end
  end

  defp advance_horizontal(position, velocity, remaining, _minimum, _maximum)
       when remaining <= 0 or velocity == 0,
       do: {position, velocity}

  defp advance_horizontal(position, velocity, remaining, minimum, maximum) when velocity > 0 do
    to_wall = (maximum - position) / velocity

    if to_wall <= remaining do
      advance_horizontal(maximum, -velocity, remaining - to_wall, minimum, maximum)
    else
      {position + velocity * remaining, velocity}
    end
  end

  defp advance_horizontal(position, velocity, remaining, minimum, maximum) when velocity < 0 do
    to_wall = (position - minimum) / -velocity

    if to_wall <= remaining do
      advance_horizontal(minimum, -velocity, remaining - to_wall, minimum, maximum)
    else
      {position + velocity * remaining, velocity}
    end
  end
end
