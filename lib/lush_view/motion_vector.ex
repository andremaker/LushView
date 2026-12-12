defmodule LushView.MotionVector do
  @moduledoc """
  Pixel-vector projection helpers for timestamped motion.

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

  @doc "Advances a scalar pixel coordinate linearly, clamps it to limits, and preserves velocity."
  @spec advance_bounded_px(number(), number(), number(), number(), number()) ::
          {number(), number()}
  def advance_bounded_px(origin_px, velocity_px_per_second, elapsed_ms, minimum_px, maximum_px)
      when is_number(origin_px) and is_number(velocity_px_per_second) and is_number(elapsed_ms) and
             is_number(minimum_px) and is_number(maximum_px) and maximum_px >= minimum_px do
    elapsed_seconds = max(elapsed_ms, 0) / 1000
    projected_px = origin_px + velocity_px_per_second * elapsed_seconds
    {min(max(projected_px, minimum_px), maximum_px), velocity_px_per_second}
  end
end
