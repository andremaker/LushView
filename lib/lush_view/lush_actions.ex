defmodule LushView.LushActions do
  @moduledoc """
  LiveView lifecycle hook for reserved `lush:action` client requests.

  A LiveView may implement `handle_lush_action/2` and return either
  `{:accept, reply_fields, socket}` or `{:reject, reason, socket}`. In
  `:client_responsive` mode, the library advances position assigns toward the
  validated client logical-position target on timed server ticks. It uses
  `:x` and `:y` when present; a target may override those names with
  `position_assigns: [:left, :top]` in `:action_targets`. If the callback is
  absent, the configured default linear handler is used.
  """

  import Phoenix.Component, only: [assign: 3]
  import Phoenix.LiveView, only: [attach_hook: 4]

  @callback handle_lush_action(request :: map(), socket :: Phoenix.LiveView.Socket.t()) ::
              {:accept, reply_fields :: map(), Phoenix.LiveView.Socket.t()}
              | {:reject, reason :: atom() | String.t(), Phoenix.LiveView.Socket.t()}
  @optional_callbacks handle_lush_action: 2

  @max_id_length 128
  @max_target_length 128
  @max_abs_velocity 100_000
  @pursuit_tick_ms 16

  @doc "Attach the reserved action event handler from a LiveView `on_mount`."
  def on_mount(:default, _params, _session, socket) do
    socket =
      socket
      |> assign(:lush_position_pursuits, %{})
      |> assign(:lush_position_pursuit_scheduled?, false)
      |> attach_hook(:lush_actions, :handle_event, fn
        "lush:action", params, socket ->
          handle_action(params, socket)

        "lush:position_ping", params, socket ->
          case refresh_position_target(params, socket) do
            {:ok, reply, socket} -> {:halt, reply, socket}
            {:error, socket} -> {:halt, %{accepted: false}, socket}
          end

        "lush:clock_ping", _params, socket ->
          {:halt, %{server_time_ms: System.monotonic_time(:millisecond)}, socket}

        _event, _params, socket ->
          {:cont, socket}
      end)

    socket =
      attach_hook(socket, :lush_position_pursuit, :handle_info, fn
        :lush_position_pursuit_tick, socket ->
          {:halt, advance_position_pursuits(socket)}

        _message, socket ->
          {:cont, socket}
      end)

    {:cont, socket}
  end

  @doc """
  Default server-authoritative linear action handler.

  Configure `:lush_action_targets` in the LiveView assigns as a map from
  permitted element IDs to `%{position: [x, y], velocity: [x, y]}`. The
  configured vector is canonical; client velocity is only intent. The handler
  stores the accepted state and owner in server assigns. A LiveView can replace
  this behavior by implementing `handle_lush_action/2`.
  """
  def default_handle_lush_action(
        %{id: id, action: :linear, target: target},
        socket
      ) do
    targets = Map.get(socket.assigns, :lush_action_targets, %{})

    case Map.get(targets, target) do
      %{position: position, velocity: velocity} ->
        with {:ok, position} <- validate_vector(position),
             {:ok, velocity} <- validate_vector(velocity) do
          timestamp = System.monotonic_time(:millisecond)

          action_state = %{
            id: id,
            action: :linear,
            target: target,
            position: position,
            velocity: velocity,
            timestamp: timestamp
          }

          states =
            Map.put(Map.get(socket.assigns, :lush_action_states, %{}), target, action_state)

          owners = Map.put(Map.get(socket.assigns, :lush_action_owners, %{}), target, id)

          socket =
            socket
            |> assign(:lush_action_states, states)
            |> assign(:lush_action_owners, owners)

          {:accept,
           %{target: target, position: position, velocity: velocity, timestamp: timestamp},
           socket}
        else
          _invalid_config -> {:reject, "invalid_target_config", socket}
        end

      _unconfigured_target ->
        {:reject, "target_unavailable", socket}
    end
  end

  def default_handle_lush_action(%{id: id, action: :stop, target: target}, socket) do
    states = Map.get(socket.assigns, :lush_action_states, %{})

    case Map.get(states, target) do
      %{position: position} = previous_state ->
        timestamp = System.monotonic_time(:millisecond)

        action_state = %{
          previous_state
          | id: id,
            action: :stop,
            velocity: [0, 0],
            timestamp: timestamp
        }

        owners = Map.delete(Map.get(socket.assigns, :lush_action_owners, %{}), target)
        states = Map.put(states, target, action_state)

        socket =
          socket
          |> assign(:lush_action_states, states)
          |> assign(:lush_action_owners, owners)

        {:accept, %{target: target, position: position, velocity: [0, 0], timestamp: timestamp},
         socket}

      _no_active_action ->
        {:reject, "action_not_active", socket}
    end
  end

  def default_handle_lush_action(_request, socket),
    do: {:reject, "unsupported_action", socket}

  defp handle_action(params, socket) do
    request_id = if is_map(params), do: params["id"], else: nil

    case validate_request(params) do
      {:ok, request} ->
        case accept_input_index(request, socket) do
          {:ok, socket} ->
            require_base_speed!(request, socket)
            dispatch(request, socket)

          :stale ->
            rejection(request.id, "stale_input", socket)
        end

      {:error, reason} ->
        rejection(valid_id(request_id), reason, socket)
    end
  end

  defp accept_input_index(%{input_index: nil}, socket), do: {:ok, socket}

  defp accept_input_index(%{target: target, input_index: index}, socket) do
    indexes = Map.get(socket.assigns, :lush_input_indexes, %{})

    if index > Map.get(indexes, target, -1) do
      {:ok, assign(socket, :lush_input_indexes, Map.put(indexes, target, index))}
    else
      :stale
    end
  end

  defp dispatch(request, socket) do
    socket_before_action = socket
    view = socket.view

    result =
      if function_exported?(view, :handle_lush_action, 2) do
        apply(view, :handle_lush_action, [request, socket])
      else
        default_handle_lush_action(request, socket)
      end

    case result do
      {:accept, reply_fields, %Phoenix.LiveView.Socket{} = socket} when is_map(reply_fields) ->
        reports = Map.get(socket.assigns, :lush_position_reports, %{})
        socket = assign(socket, :lush_position_reports, Map.delete(reports, request.target))

        {reply_fields, socket} =
          reconcile_accepted_action(request, reply_fields, socket, socket_before_action)

        reply = Map.merge(reply_fields, %{id: request.id, accepted: true})
        {:halt, reply, socket}

      {:reject, reason, %Phoenix.LiveView.Socket{} = socket} ->
        rejection(request.id, safe_reason(reason), socket)

      _other ->
        {:halt, rejection(request.id, "invalid_action_response", socket)}
    end
  rescue
    _error -> rejection(request.id, "action_error", socket)
  end

  defp require_base_speed!(request, socket) do
    config = action_target_config(socket, request.target)
    reconciliation = Map.get(config, :reconciliation, %{})
    mode = Map.get(reconciliation, :mode, request.reconciliation_mode)
    speed = Map.get(config, :base_speed, Map.get(config, :speed_px_per_second))

    if mode == :client_responsive and not (is_number(speed) and speed > 0) do
      raise ArgumentError,
            "client-responsive movement target #{inspect(request.target)} requires a positive base_speed"
    end
  end

  defp reconcile_accepted_action(
         %{requested_position: [_, _]} = request,
         %{position: [_, _], velocity: next_velocity} = reply_fields,
         socket,
         socket_before_action
       ) do
    target_config = action_target_config(socket_before_action, request.target)
    configured_reconciliation = Map.get(target_config, :reconciliation, %{})
    mode = Map.get(configured_reconciliation, :mode, request.reconciliation_mode)

    if mode != :client_responsive do
      {reply_fields, socket}
    else
      target_position =
        LushView.Reconciliation.project_position(
          request.requested_position,
          vector(next_velocity),
          request_position_age_ms(request)
        )
        |> LushView.Reconciliation.clamp_position(request.bounds)

      next_velocity =
        LushView.Reconciliation.constrain_velocity(
          target_position,
          vector(next_velocity),
          request.bounds
        )

      {socket, current_position} =
        begin_position_pursuit(
          socket,
          socket_before_action,
          request.target,
          target_config,
          reply_fields.position,
          target_position,
          vector(next_velocity),
          request.bounds
        )

      reports = Map.get(socket.assigns, :lush_position_reports, %{})

      report = %{
        id: request.id,
        velocity: next_velocity,
        timestamp: request.position_timestamp_ms,
        bounds: request.bounds
      }

      socket = assign(socket, :lush_position_reports, Map.put(reports, request.target, report))

      {reply_fields |> Map.put(:position, current_position) |> Map.put(:velocity, next_velocity),
       socket}
    end
  end

  defp reconcile_accepted_action(_request, reply_fields, socket, _socket_before_action),
    do: {reply_fields, socket}

  defp refresh_position_target(%{"id" => id, "target" => target} = params, socket) do
    reports = Map.get(socket.assigns, :lush_position_reports, %{})

    with %{id: ^id, timestamp: previous} = report <- Map.get(reports, target),
         {:ok, [_x, _y] = position} <-
           validate_optional_vector(params["position"], "invalid_position"),
         {:ok, [_vx, _vy] = velocity} <- validate_vector(params["velocity"]),
         {:ok, bounds} <- validate_optional_bounds(params["bounds"]),
         {:ok, timestamp} when is_number(timestamp) <-
           validate_optional_time(params["position_timestamp_ms"]),
         true <- is_nil(previous) or timestamp > previous,
         {:ok, age_ms} <- validate_optional_time(params["position_age_ms"]),
         {:ok, server_timestamp} <- validate_optional_time(params["position_server_timestamp_ms"]) do
      config = action_target_config(socket, target)

      age =
        request_position_age_ms(%{
          position_server_timestamp_ms: server_timestamp,
          position_age_ms: age_ms
        })

      bounds = bounds || Map.get(report, :bounds)

      endpoint =
        LushView.Reconciliation.project_position(position, velocity, age)
        |> LushView.Reconciliation.clamp_position(bounds)

      velocity = LushView.Reconciliation.constrain_velocity(endpoint, velocity, bounds)

      {socket, current_position} =
        begin_position_pursuit(
          socket,
          socket,
          target,
          config,
          position,
          endpoint,
          velocity,
          bounds
        )

      socket =
        assign(
          socket,
          :lush_position_reports,
          Map.put(reports, target, %{
            report
            | velocity: velocity,
              timestamp: timestamp,
              bounds: bounds
          })
        )

      {:ok,
       %{
         accepted: true,
         server_position: current_position,
         target_position: endpoint,
         velocity: velocity,
         bounds: bounds,
         position_timestamp_ms: timestamp
       }, socket}
    else
      _ -> {:error, socket}
    end
  end

  defp refresh_position_target(_params, socket), do: {:error, socket}

  defp action_target_config(socket, target) do
    targets =
      Map.get(
        socket.assigns,
        :action_targets,
        Map.get(socket.assigns, :lush_action_targets, %{})
      )

    Map.get(targets, target, %{})
  end

  defp request_position_age_ms(%{position_server_timestamp_ms: timestamp})
       when is_number(timestamp) do
    max(System.monotonic_time(:millisecond) - timestamp, 0)
  end

  defp request_position_age_ms(%{position_age_ms: age_ms}), do: age_ms || 0

  defp begin_position_pursuit(
         socket,
         socket_before_action,
         target,
         target_config,
         reply_position,
         target_position,
         next_velocity,
         bounds
       ) do
    current_position =
      current_server_position(socket_before_action, target, target_config, reply_position)
      |> LushView.Reconciliation.clamp_position(bounds)

    target_position = LushView.Reconciliation.clamp_position(target_position, bounds)

    next_velocity =
      LushView.Reconciliation.constrain_velocity(target_position, next_velocity, bounds)

    previous_velocity =
      case Map.get(socket_before_action.assigns, :lush_action_states, %{}) do
        %{^target => %{velocity: velocity}} -> vector(velocity)
        _missing -> vector(Map.get(socket_before_action.assigns, :velocity_px_per_second, [0, 0]))
      end

    speeds = Map.get(socket.assigns, :lush_normal_movement_speeds, %{})
    prior_speed = vector_magnitude(previous_velocity)
    remembered_speed = Map.get(speeds, target)

    configured_speed =
      Map.get(target_config, :base_speed, Map.get(target_config, :speed_px_per_second))

    speed =
      case configured_speed do
        value when is_number(value) and value >= 0 -> value
        _ when is_number(remembered_speed) and remembered_speed >= 0 -> remembered_speed
        _ when prior_speed > 0 -> prior_speed
        _ -> 0
      end

    socket = assign(socket, :lush_normal_movement_speeds, Map.put(speeds, target, speed))
    socket = put_position_assigns(socket, target, target_config, current_position)
    action_states = Map.get(socket.assigns, :lush_action_states, %{})

    action_states =
      case Map.get(action_states, target) do
        %{velocity: _velocity} = state ->
          Map.put(action_states, target, Map.put(state, :velocity, next_velocity))

        _missing ->
          action_states
      end

    socket = assign(socket, :lush_action_states, action_states)
    pursuits = Map.get(socket.assigns, :lush_position_pursuits, %{})

    if speed <= 0 or
         (current_position == target_position and vector_magnitude(next_velocity) == 0) do
      pursuits = Map.delete(pursuits, target)
      {assign(socket, :lush_position_pursuits, pursuits), current_position}
    else
      pursuit = %{
        position: current_position,
        target: target_position,
        target_velocity: next_velocity,
        bounds: bounds,
        speed: speed,
        updated_at: System.monotonic_time(:millisecond),
        position_assigns: position_assign_keys(target_config, socket.assigns),
        timestamp_assign:
          Map.get(
            target_config,
            :timestamp_assign,
            if(Map.has_key?(socket.assigns, :sampled_at), do: :sampled_at)
          )
      }

      socket = assign(socket, :lush_position_pursuits, Map.put(pursuits, target, pursuit))

      socket =
        if socket.assigns.lush_position_pursuit_scheduled? do
          socket
        else
          Process.send_after(self(), :lush_position_pursuit_tick, @pursuit_tick_ms)
          assign(socket, :lush_position_pursuit_scheduled?, true)
        end

      {socket, current_position}
    end
  end

  defp current_server_position(socket, target, target_config, fallback) do
    case position_assign_keys(target_config, socket.assigns) do
      [x_key, y_key] ->
        case {Map.get(socket.assigns, x_key), Map.get(socket.assigns, y_key)} do
          {x, y} when is_number(x) and is_number(y) -> [x, y]
          _invalid_assigns -> action_state_position(socket, target, fallback)
        end

      _without_assigns ->
        action_state_position(socket, target, Map.get(target_config, :position, fallback))
    end
  end

  defp action_state_position(socket, target, fallback) do
    case Map.get(Map.get(socket.assigns, :lush_action_states, %{}), target) do
      %{position: [x, y]} when is_number(x) and is_number(y) -> [x, y]
      _missing_position -> fallback
    end
  end

  defp position_assign_keys(target_config, assigns) do
    keys =
      Map.get(target_config, :position_assigns) ||
        if(Map.has_key?(assigns, :x) and Map.has_key?(assigns, :y), do: [:x, :y])

    case keys do
      [x_key, y_key] when is_atom(x_key) and is_atom(y_key) -> keys
      _invalid_mapping -> nil
    end
  end

  defp put_position_assigns(socket, target, target_config, [x, y] = position) do
    keys =
      Map.get(target_config, :position_assigns) ||
        if(Map.has_key?(socket.assigns, :x) and Map.has_key?(socket.assigns, :y),
          do: [:x, :y]
        )

    socket =
      case keys do
        [x_key, y_key] when is_atom(x_key) and is_atom(y_key) ->
          socket
          |> assign(x_key, x)
          |> assign(y_key, y)

        _invalid_mapping ->
          socket
      end

    action_states = Map.get(socket.assigns, :lush_action_states, %{})

    case Map.get(action_states, target) do
      %{position: _previous_position} = action_state ->
        action_states = Map.put(action_states, target, Map.put(action_state, :position, position))
        assign(socket, :lush_action_states, action_states)

      _missing_state ->
        socket
    end
  end

  @doc false
  def advance_position_pursuits(
        socket,
        now \\ System.monotonic_time(:millisecond),
        schedule? \\ true
      ) do
    pursuits = Map.get(socket.assigns, :lush_position_pursuits, %{})
    action_states = Map.get(socket.assigns, :lush_action_states, %{})

    {socket, pursuits, action_states} =
      Enum.reduce(pursuits, {socket, %{}, action_states}, fn {target, pursuit},
                                                             {socket, pending, states} ->
        elapsed_ms = max(now - pursuit.updated_at, 0)

        target_velocity = Map.get(pursuit, :target_velocity, [0, 0])

        projected_target =
          LushView.Reconciliation.project_position(pursuit.target, target_velocity, elapsed_ms)
          |> LushView.Reconciliation.clamp_position(Map.get(pursuit, :bounds))

        target_velocity =
          LushView.Reconciliation.constrain_velocity(
            projected_target,
            target_velocity,
            Map.get(pursuit, :bounds)
          )

        position =
          LushView.Reconciliation.pursue_position(
            pursuit.position,
            projected_target,
            pursuit.speed,
            elapsed_ms
          )
          |> LushView.Reconciliation.clamp_position(Map.get(pursuit, :bounds))

        socket =
          case {pursuit.position_assigns, position} do
            {[_x_key, _y_key] = [x_key, y_key], [x, y]} ->
              socket |> assign(x_key, x) |> assign(y_key, y)

            _without_assigns ->
              socket
          end

        socket =
          case pursuit.timestamp_assign do
            key when is_atom(key) and not is_nil(key) -> assign(socket, key, now)
            _without_timestamp_assign -> socket
          end

        states =
          case Map.get(states, target) do
            %{position: _previous_position} = state ->
              Map.put(
                states,
                target,
                Map.put(state, :position, position)
                |> Map.put(:velocity, target_velocity)
                |> Map.put(:timestamp, now)
              )

            _missing_state ->
              states
          end

        if position == projected_target and vector_magnitude(target_velocity) == 0 do
          {socket, pending, states}
        else
          next_pursuit =
            pursuit
            |> Map.put(:position, position)
            |> Map.put(:target, projected_target)
            |> Map.put(:target_velocity, target_velocity)
            |> Map.put(:updated_at, now)

          {socket, Map.put(pending, target, next_pursuit), states}
        end
      end)

    socket =
      socket
      |> assign(:lush_action_states, action_states)
      |> assign(:lush_position_pursuits, pursuits)
      |> assign(:lush_position_pursuit_scheduled?, false)

    if schedule? and map_size(pursuits) > 0 do
      Process.send_after(self(), :lush_position_pursuit_tick, @pursuit_tick_ms)
      assign(socket, :lush_position_pursuit_scheduled?, true)
    else
      socket
    end
  end

  defp vector(%{x: x, y: y}), do: [x, y]
  defp vector([x, y]), do: [x, y]
  defp vector(_velocity), do: [0, 0]

  defp vector_magnitude([x, y]), do: :math.sqrt(x * x + y * y)
  defp vector_magnitude(_velocity), do: 0

  defp validate_request(
         %{
           "id" => id,
           "action" => "linear",
           "target" => target,
           "velocity" => velocity
         } = params
       ) do
    with {:ok, id} <- validate_id(id),
         {:ok, target} <- validate_target(target),
         {:ok, input_index} <- validate_input_index(Map.get(params, "input_index")),
         {:ok, velocity} <- validate_vector(velocity),
         {:ok, requested_position} <-
           validate_optional_vector(Map.get(params, "position"), "invalid_position"),
         {:ok, bounds} <- validate_optional_bounds(Map.get(params, "bounds")),
         {:ok, position_timestamp_ms} <-
           validate_optional_time(Map.get(params, "position_timestamp_ms")),
         {:ok, position_server_timestamp_ms} <-
           validate_optional_time(Map.get(params, "position_server_timestamp_ms")),
         {:ok, position_age_ms} <-
           validate_optional_time(Map.get(params, "position_age_ms")),
         {:ok, reconciliation_window_ms} <-
           validate_optional_window(Map.get(params, "reconciliation_window_ms")),
         {:ok, reconciliation_mode} <-
           validate_optional_mode(Map.get(params, "reconciliation_mode")) do
      {:ok,
       %{
         id: id,
         action: :linear,
         target: target,
         input_index: input_index,
         requested_velocity: velocity,
         requested_position: requested_position,
         position_timestamp_ms: position_timestamp_ms,
         bounds: bounds,
         position_server_timestamp_ms: position_server_timestamp_ms,
         position_age_ms: position_age_ms,
         reconciliation_window_ms: reconciliation_window_ms,
         reconciliation_mode: reconciliation_mode
       }}
    end
  end

  defp validate_request(%{"id" => id, "action" => "stop", "target" => target} = params) do
    with {:ok, id} <- validate_id(id),
         {:ok, target} <- validate_target(target),
         {:ok, input_index} <- validate_input_index(Map.get(params, "input_index")),
         {:ok, requested_position} <-
           validate_optional_vector(Map.get(params, "position"), "invalid_position"),
         {:ok, bounds} <- validate_optional_bounds(Map.get(params, "bounds")),
         {:ok, position_timestamp_ms} <-
           validate_optional_time(Map.get(params, "position_timestamp_ms")),
         {:ok, position_server_timestamp_ms} <-
           validate_optional_time(Map.get(params, "position_server_timestamp_ms")),
         {:ok, position_age_ms} <-
           validate_optional_time(Map.get(params, "position_age_ms")),
         {:ok, reconciliation_window_ms} <-
           validate_optional_window(Map.get(params, "reconciliation_window_ms")),
         {:ok, reconciliation_mode} <-
           validate_optional_mode(Map.get(params, "reconciliation_mode")) do
      {:ok,
       %{
         id: id,
         action: :stop,
         target: target,
         input_index: input_index,
         requested_position: requested_position,
         position_timestamp_ms: position_timestamp_ms,
         bounds: bounds,
         position_server_timestamp_ms: position_server_timestamp_ms,
         position_age_ms: position_age_ms,
         reconciliation_window_ms: reconciliation_window_ms,
         reconciliation_mode: reconciliation_mode
       }}
    end
  end

  defp validate_request(%{"action" => action}) when action != "linear",
    do: {:error, "unsupported_action"}

  defp validate_request(_params), do: {:error, "invalid_request"}

  defp validate_input_index(nil), do: {:ok, nil}
  defp validate_input_index(value) when is_integer(value) and value >= 0, do: {:ok, value}
  defp validate_input_index(_value), do: {:error, "invalid_input_index"}

  defp validate_id(id)
       when is_binary(id) and byte_size(id) > 0 and byte_size(id) <= @max_id_length,
       do: {:ok, id}

  defp validate_id(_id), do: {:error, "invalid_id"}

  defp valid_id(id) do
    case validate_id(id) do
      {:ok, id} -> id
      _ -> nil
    end
  end

  defp validate_target(target)
       when is_binary(target) and byte_size(target) > 0 and
              byte_size(target) <= @max_target_length,
       do: {:ok, target}

  defp validate_target(_target), do: {:error, "invalid_target"}

  defp validate_optional_vector(nil, _reason), do: {:ok, nil}

  defp validate_optional_vector(vector, reason) do
    case validate_vector(vector) do
      {:ok, vector} -> {:ok, vector}
      _invalid_vector -> {:error, reason}
    end
  end

  defp validate_optional_bounds(nil), do: {:ok, nil}

  defp validate_optional_bounds([x_bounds, y_bounds] = bounds) do
    if valid_bound?(x_bounds) and valid_bound?(y_bounds) and
         (not is_nil(x_bounds) or not is_nil(y_bounds)) do
      {:ok, bounds}
    else
      {:error, "invalid_bounds"}
    end
  end

  defp validate_optional_bounds(_bounds), do: {:error, "invalid_bounds"}

  defp valid_bound?(nil), do: true

  defp valid_bound?([minimum, maximum]) do
    valid_number?(minimum) and valid_number?(maximum) and maximum >= minimum
  end

  defp valid_bound?(_bound), do: false

  defp validate_optional_window(nil), do: {:ok, nil}

  defp validate_optional_window(window_ms)
       when is_number(window_ms) and window_ms >= 0 and window_ms == window_ms,
       do: {:ok, window_ms}

  defp validate_optional_window(_window_ms), do: {:error, "invalid_reconciliation_window"}

  defp validate_optional_time(nil), do: {:ok, nil}

  defp validate_optional_time(value) when is_number(value) and value >= 0 and value == value,
    do: {:ok, value}

  defp validate_optional_time(_value), do: {:error, "invalid_position_timing"}

  defp validate_optional_mode(nil), do: {:ok, nil}
  defp validate_optional_mode("client-responsive"), do: {:ok, :client_responsive}
  defp validate_optional_mode(_mode), do: {:error, "invalid_reconciliation_mode"}

  defp validate_vector([x, y]) do
    if valid_number?(x) and valid_number?(y) and abs(x) <= @max_abs_velocity and
         abs(y) <= @max_abs_velocity do
      {:ok, [x, y]}
    else
      {:error, "invalid_velocity"}
    end
  end

  defp validate_vector(_velocity), do: {:error, "invalid_velocity"}

  defp rejection(id, reason, socket),
    do: {:halt, %{id: id, accepted: false, reason: reason}, socket}

  defp safe_reason(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp safe_reason(reason) when is_binary(reason) and byte_size(reason) <= 64, do: reason
  defp safe_reason(_reason), do: "rejected"

  defp valid_number?(number) when is_integer(number), do: true

  defp valid_number?(number) when is_float(number),
    do: number == number and abs(number) <= @max_abs_velocity

  defp valid_number?(_number), do: false
end
