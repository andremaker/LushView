defmodule LushView.Reconciliation do
  @moduledoc """
  Resolves a client-reported position against the server position for the
  selected reconciliation mode.
  """

  @doc """
  Resolves a client position using the target's configured reconciliation mode.

  In `:client_responsive` mode, the client position is accepted when it is
  within the snap distance; otherwise the server position is retained. The
  snap distance is the faster of the current and next movement speeds
  multiplied by the selected time window in seconds.
  """
  @spec resolve_position(
          map() | nil,
          [number()],
          [number()] | nil,
          [number()],
          [number()],
          number() | nil
        ) :: [number()]
  def resolve_position(
        %{mode: :client_responsive} = configuration,
        [server_x, server_y] = server_position,
        [client_x, client_y] = client_position,
        current_velocity,
        next_velocity,
        requested_window_ms
      ) do
    default_window_ms = Map.get(configuration, :window_ms, 0)

    window_ms =
      case requested_window_ms do
        value when is_number(value) and value >= 0 -> value
        _missing_or_invalid -> default_window_ms
      end

    current_speed = vector_magnitude(current_velocity)
    next_speed = vector_magnitude(next_velocity)

    tolerance_px = max(current_speed, next_speed) * window_ms / 1000

    distance_x = client_x - server_x
    distance_y = client_y - server_y

    if :math.sqrt(distance_x * distance_x + distance_y * distance_y) <= tolerance_px do
      client_position
    else
      server_position
    end
  end

  def resolve_position(
        _configuration,
        server_position,
        _client_position,
        _current_velocity,
        _next_velocity,
        _window_ms
      ),
      do: server_position

  defp vector_magnitude([x, y]), do: :math.sqrt(x * x + y * y)
  defp vector_magnitude(_velocity), do: 0
end
