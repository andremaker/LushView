defmodule LushView.ActionCourseOld do
  @moduledoc """
  Builds and deterministically samples timestamped, repeating action courses.

  Positions are pixel coordinates, durations are milliseconds, and sampled
  velocities are pixels per second. Action courses are plain maps so their public
  representation can be serialized as `data-lush-action-course` JSON.
  """

  @type point :: [number()]
  @type action ::
          %{
            required(:to) => point(),
            required(:duration_ms) => number(),
            optional(:ramp_ms) => number()
          }
          | %{required(:pause_ms) => number()}
  @type action_course :: %{
          id: String.t(),
          started_at: number(),
          origin: point(),
          actions: [map()],
          repeat: boolean()
        }

  @doc "Builds and validates an action course from keyword options or a map."
  @spec new(keyword() | map()) :: {:ok, action_course()} | {:error, atom()}
  def new(options) when is_list(options), do: options |> Map.new() |> new()

  def new(options) when is_map(options) do
    id = value(options, :id)
    started_at = value(options, :started_at)
    origin = value(options, :origin)
    actions = value(options, :actions)
    repeat = value(options, :repeat, true)

    with :ok <- validate_id(id),
         :ok <- validate_time(started_at),
         :ok <- validate_point(origin),
         :ok <- validate_repeat(repeat),
         {:ok, normalized_actions, endpoint} <- normalize_actions(actions, origin),
         :ok <- validate_closed_loop(repeat, origin, endpoint) do
      {:ok,
       %{
         id: id,
         started_at: started_at,
         origin: origin,
         actions: normalized_actions,
         repeat: repeat
       }}
    end
  end

  def new(_options), do: {:error, :invalid_action_course}

  @doc "Builds an action course or raises `ArgumentError` when its definition is invalid."
  @spec new!(keyword() | map()) :: action_course()
  def new!(options) do
    case new(options) do
      {:ok, action_course} -> action_course
      {:error, reason} -> raise ArgumentError, "invalid action course: #{reason}"
    end
  end

  @doc "Returns JSON-ready string keys and string-keyed action fields."
  @spec to_json_map(action_course()) :: map()
  def to_json_map(action_course) do
    %{
      "id" => action_course.id,
      "started_at" => action_course.started_at,
      "origin" => action_course.origin,
      "actions" => Enum.map(action_course.actions, &json_action/1),
      "repeat" => action_course.repeat
    }
  end

  @doc "Samples an action course at absolute server monotonic time in milliseconds."
  @spec sample(action_course(), number()) :: %{
          position: point(),
          velocity: point(),
          completed?: boolean()
        }
  def sample(%{origin: origin, actions: actions, started_at: started_at, repeat: repeat}, now_ms)
      when is_number(now_ms) do
    elapsed_ms = now_ms - started_at
    duration_ms = Enum.reduce(actions, 0, &(&1.duration_ms + &2))

    cond do
      elapsed_ms <= 0 ->
        result(origin, [0.0, 0.0], false)

      duration_ms == 0 ->
        result(endpoint(actions, origin), [0.0, 0.0], not repeat)

      repeat ->
        sample_at(actions, origin, rem_float(elapsed_ms, duration_ms))

      elapsed_ms >= duration_ms ->
        result(endpoint(actions, origin), [0.0, 0.0], true)

      true ->
        sample_at(actions, origin, elapsed_ms)
    end
  end

  def sample(_action_course, _now_ms), do: raise(ArgumentError, "now_ms must be a number")

  defp sample_at(actions, origin, elapsed_ms) do
    {position, velocity, _remaining} =
      Enum.reduce_while(actions, {origin, [0.0, 0.0], elapsed_ms}, fn action,
                                                                      {position, _velocity,
                                                                       remaining} ->
        if remaining < action.duration_ms do
          {:halt, sample_action(action, position, remaining)}
        else
          {:cont, {action_endpoint(action, position), [0.0, 0.0], remaining - action.duration_ms}}
        end
      end)

    result(position, velocity, false)
  end

  defp sample_action(%{type: :pause}, position, _elapsed_ms),
    do: {position, [0.0, 0.0], 0}

  defp sample_action(
         %{type: :leg, to: target, duration_ms: duration_ms, ramp_ms: ramp_ms},
         origin,
         elapsed_ms
       ) do
    {offset, speed} = leg_sample(origin, target, duration_ms, ramp_ms, elapsed_ms)
    {offset, speed, 0}
  end

  defp leg_sample(origin, target, duration_ms, ramp_ms, elapsed_ms) do
    dx = Enum.at(target, 0) - Enum.at(origin, 0)
    dy = Enum.at(target, 1) - Enum.at(origin, 1)
    seconds = elapsed_ms / 1000
    duration_s = duration_ms / 1000
    ramp_s = ramp_ms / 1000

    cond do
      dx == 0 and dy == 0 ->
        {target, [0.0, 0.0]}

      ramp_s == 0 ->
        fraction = min(max(seconds / duration_s, 0), 1)
        {point_lerp(origin, target, fraction), [dx / duration_s, dy / duration_s]}

      true ->
        fraction_speed = 1 / (duration_s - ramp_s)

        {fraction, fraction_velocity} =
          cond do
            seconds < ramp_s ->
              {fraction_speed * seconds * seconds / (2 * ramp_s),
               fraction_speed * seconds / ramp_s}

            seconds <= duration_s - ramp_s ->
              {fraction_speed * (seconds - ramp_s / 2), fraction_speed}

            true ->
              remaining_s = duration_s - seconds

              {1 - fraction_speed * remaining_s * remaining_s / (2 * ramp_s),
               fraction_speed * remaining_s / ramp_s}
          end

        fraction = min(max(fraction, 0), 1)
        {point_lerp(origin, target, fraction), [dx * fraction_velocity, dy * fraction_velocity]}
    end
  end

  defp normalize_actions(actions, origin) when is_list(actions) and actions != [] do
    Enum.reduce_while(actions, {:ok, [], origin}, fn action, {:ok, normalized, position} ->
      case normalize_action(action, position) do
        {:ok, normalized_action, next_position} ->
          {:cont, {:ok, [normalized_action | normalized], next_position}}

        error ->
          {:halt, error}
      end
    end)
    |> case do
      {:ok, normalized, endpoint} -> {:ok, Enum.reverse(normalized), endpoint}
      error -> error
    end
  end

  defp normalize_actions(_actions, _origin), do: {:error, :invalid_actions}

  defp normalize_action(action, position) when is_map(action) do
    case {value(action, :to), value(action, :duration_ms), value(action, :pause_ms)} do
      {target, duration, nil} ->
        ramp = value(action, :ramp_ms, 0)

        with :ok <- validate_point(target),
             :ok <- validate_duration(duration),
             :ok <- validate_ramp(ramp, duration) do
          {:ok, %{type: :leg, to: target, duration_ms: duration, ramp_ms: ramp}, target}
        end

      {nil, nil, pause_ms} ->
        with :ok <- validate_duration(pause_ms) do
          {:ok, %{type: :pause, duration_ms: pause_ms}, position}
        end

      _other ->
        {:error, :invalid_action}
    end
  end

  defp normalize_action(_action, _position), do: {:error, :invalid_action}

  defp validate_id(id) when is_binary(id) and byte_size(id) > 0 and byte_size(id) <= 128, do: :ok
  defp validate_id(_id), do: {:error, :invalid_id}

  defp validate_time(value) when is_number(value) and value == value, do: :ok
  defp validate_time(_value), do: {:error, :invalid_started_at}

  defp validate_point([x, y]) when is_number(x) and is_number(y) and x == x and y == y, do: :ok
  defp validate_point(_point), do: {:error, :invalid_point}

  defp validate_repeat(value) when is_boolean(value), do: :ok
  defp validate_repeat(_value), do: {:error, :invalid_repeat}

  defp validate_duration(value) when is_number(value) and value > 0 and value == value, do: :ok
  defp validate_duration(_value), do: {:error, :invalid_duration}

  defp validate_ramp(value, duration)
       when is_number(value) and value >= 0 and value <= duration / 2 and value == value,
       do: :ok

  defp validate_ramp(_value, _duration), do: {:error, :invalid_ramp}

  defp validate_closed_loop(false, _origin, _endpoint), do: :ok
  defp validate_closed_loop(true, origin, endpoint) when origin == endpoint, do: :ok

  defp validate_closed_loop(true, _origin, _endpoint),
    do: {:error, :repeating_action_course_must_be_closed}

  defp endpoint(actions, origin),
    do: Enum.reduce(actions, origin, fn action, position -> action_endpoint(action, position) end)

  defp action_endpoint(%{type: :leg, to: target}, _position), do: target
  defp action_endpoint(%{type: :pause}, position), do: position

  defp point_lerp([x, y], [target_x, target_y], fraction),
    do: [x + (target_x - x) * fraction, y + (target_y - y) * fraction]

  defp result(position, velocity, completed?),
    do: %{position: position, velocity: velocity, completed?: completed?}

  defp rem_float(value, divisor) when is_integer(value) and is_integer(divisor),
    do: rem(value, divisor)

  defp rem_float(value, divisor), do: value - :math.floor(value / divisor) * divisor

  defp json_action(%{type: :leg, to: target, duration_ms: duration, ramp_ms: 0}),
    do: %{"to" => target, "duration_ms" => duration}

  defp json_action(%{type: :leg, to: target, duration_ms: duration, ramp_ms: ramp}),
    do: %{"to" => target, "duration_ms" => duration, "ramp_ms" => ramp}

  defp json_action(%{type: :pause, duration_ms: duration}), do: %{"pause_ms" => duration}

  defp value(map, key, default \\ nil),
    do: Map.get(map, key, Map.get(map, Atom.to_string(key), default))
end
