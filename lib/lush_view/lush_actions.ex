defmodule LushView.LushActions do
  @moduledoc """
  LiveView lifecycle hook for reserved `lush:action` client requests.

  A LiveView may implement `handle_lush_action/2` and return either
  `{:accept, reply_fields, socket}` or `{:reject, reason, socket}`. In
  `:client_responsive` policy, the library advances position toward the validated
  client logical-position target on timed server ticks. A target may opt into
  application assigns with `position_assigns: [:x, :y]` in `:action_targets`;
  without that mapping, position stays in library-private socket state. If the
  callback is absent, the configured default linear handler is used.
  """

  import Phoenix.Component, only: [assign: 3]
  import Phoenix.LiveView, only: [attach_hook: 4]

  alias LushView.ActionCourseOld, as: ActionCourse
  alias LushView.ActorRuntime
  alias LushView.MotionVector

  @runtime_key :lush_view
  @default_render_assign :lush

  @callback handle_lush_action(request :: map(), socket :: Phoenix.LiveView.Socket.t()) ::
              {:accept, reply_fields :: map(), Phoenix.LiveView.Socket.t()}
              | {:reject, reason :: atom() | String.t(), Phoenix.LiveView.Socket.t()}
  @optional_callbacks handle_lush_action: 2

  @max_id_length 128
  @max_target_length 128
  @max_abs_velocity 100_000
  @pursuit_tick_ms 16
  @default_action_tick_interval_ms 100
  @default_actor_tick_interval_ms 100

  @doc "Attach the reserved action event handler from a LiveView `on_mount`."
  def on_mount(:default, params, session, socket),
    do:
      on_mount(
        {:default, @default_render_assign, @default_actor_tick_interval_ms},
        params,
        session,
        socket
      )

  def on_mount({:default, render_assign}, _params, _session, socket)
      when is_atom(render_assign) and not is_nil(render_assign),
      do: on_mount({:default, render_assign, @default_actor_tick_interval_ms}, %{}, %{}, socket)

  def on_mount({:default, render_assign, actor_tick_interval_ms}, _params, _session, socket)
      when is_atom(render_assign) and not is_nil(render_assign) do
    socket =
      socket
      |> update_runtime(%{pursuits: %{}, pursuit_scheduled?: false, render_assign: render_assign})
      |> initialize_render_state(render_assign)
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

        :lush_action_tick, socket ->
          {:halt, advance_actions(socket)}

        _message, socket ->
          {:cont, socket}
      end)

    {:cont, ActorRuntime.attach(socket, tick_interval_ms: actor_tick_interval_ms)}
  end

  def on_mount(options, _params, _session, socket) when is_list(options) do
    render_assign = Keyword.get(options, :assign, @default_render_assign)

    actor_tick_interval_ms =
      Keyword.get(options, :actor_tick_interval_ms, @default_actor_tick_interval_ms)

    on_mount({:default, render_assign, actor_tick_interval_ms}, %{}, %{}, socket)
  end

  @doc """
  Default server-authoritative linear action handler.

  Configure `:lush_action_targets` in the LiveView assigns as a map from
  permitted element IDs to `%{position: [x, y], velocity: [x, y]}`. The
  configured vector is canonical; client velocity is only intent. The handler
  stores the accepted state and owner in library-private socket state. A LiveView can replace
  this behavior by implementing `handle_lush_action/2`.
  """
  def default_handle_lush_action(
        %{id: id, action: :linear, target: target} = request,
        socket
      ) do
    config = action_target_config(socket, target)

    with true <- is_map(config) and map_size(config) > 0,
         {:ok, velocity} <- configured_velocity(request, config),
         timestamp = action_timestamp(socket, target),
         {:ok, origin} <- configured_origin(socket, request, target, config, timestamp) do
      course = configured_action_course(id, timestamp, origin, velocity, config)

      sample =
        if course,
          do: ActionCourse.sample(course, timestamp),
          else: %{position: origin, velocity: velocity}

      position = clamp_config_position(sample.position, Map.get(config, :bounds))

      state = %{
        id: id,
        action: :linear,
        target: target,
        position: position,
        velocity: sample.velocity,
        timestamp: timestamp,
        bounds: Map.get(config, :bounds),
        course: course,
        tick_interval_ms: action_tick_interval(config)
      }

      socket = put_active_action(socket, target, state)
      course_json = if course, do: ActionCourse.to_json_map(course)

      reply = %{
        target: target,
        position: position,
        velocity: sample.velocity,
        timestamp: timestamp
      }

      reply = if course_json, do: Map.put(reply, :course, course_json), else: reply
      {:accept, reply, socket}
    else
      false -> {:reject, "target_unavailable", socket}
      _invalid_target_config -> {:reject, "invalid_target_config", socket}
    end
  end

  def default_handle_lush_action(%{id: id, action: :stop, target: target} = request, socket) do
    states = runtime_get(socket, :states, %{})

    case Map.get(states, target) do
      %{position: _position} = previous_state ->
        timestamp = System.monotonic_time(:millisecond)
        sampled = sample_action_state(previous_state, timestamp)
        requested_position = Map.get(request, :requested_position)

        position =
          clamp_config_position(
            requested_position || sampled.position,
            Map.get(previous_state, :bounds)
          )

        action_state =
          Map.merge(previous_state, %{
            id: id,
            action: :stop,
            position: position,
            velocity: [0.0, 0.0],
            timestamp: timestamp,
            course: nil
          })

        states = Map.put(states, target, action_state)
        owners = Map.delete(runtime_get(socket, :owners, %{}), target)
        positions = Map.put(runtime_get(socket, :positions, %{}), target, position)
        socket = update_runtime(socket, %{states: states, owners: owners, positions: positions})

        socket =
          put_render_sample(socket, target, position, [0.0, 0.0], timestamp, id, nil, :idle)

        {:accept,
         %{target: target, position: position, velocity: [0.0, 0.0], timestamp: timestamp},
         socket}

      _no_active_action ->
        {:reject, "action_not_active", socket}
    end
  end

  def default_handle_lush_action(_request, socket),
    do: {:reject, "unsupported_action", socket}

  @doc "Returns the server position for a target, including private library state."
  def position(socket, target) when is_binary(target) do
    config = action_target_config(socket, target)
    fallback = private_position(socket, target) || Map.get(config, :position)
    current_server_position(socket, target, config, fallback)
  end

  def position(_socket, _target), do: nil

  defp handle_action(params, socket) do
    request_id = if is_map(params), do: params["id"], else: nil

    case validate_request(params) do
      {:ok, request} ->
        require_base_speed!(request, socket)
        dispatch(request, socket)

      {:error, reason} ->
        rejection(valid_id(request_id), reason, socket)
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
        reports = runtime_get(socket, :reports, %{})
        socket = update_runtime(socket, %{reports: Map.delete(reports, request.target)})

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

    policy =
      Map.get(
        reconciliation,
        :policy,
        request.reconciliation_policy
      )

    speed = Map.get(config, :base_speed, Map.get(config, :speed_px_per_second))

    if policy == :client_responsive and not (is_number(speed) and speed > 0) do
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

    policy =
      Map.get(
        configured_reconciliation,
        :policy,
        request.reconciliation_policy
      )

    if policy != :client_responsive do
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

      reports = runtime_get(socket, :reports, %{})

      report = %{
        id: request.id,
        velocity: next_velocity,
        timestamp: request.position_timestamp_ms,
        bounds: request.bounds
      }

      socket = update_runtime(socket, %{reports: Map.put(reports, request.target, report)})

      {reply_fields |> Map.put(:position, current_position) |> Map.put(:velocity, next_velocity),
       socket}
    end
  end

  defp reconcile_accepted_action(_request, reply_fields, socket, _socket_before_action),
    do: {reply_fields, socket}

  defp refresh_position_target(%{"id" => id, "target" => target} = params, socket) do
    reports = runtime_get(socket, :reports, %{})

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
        update_runtime(socket, %{
          reports:
            Map.put(reports, target, %{
              report
              | velocity: velocity,
                timestamp: timestamp,
                bounds: bounds
            })
        })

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
      case runtime_get(socket_before_action, :states, %{}) do
        %{^target => %{velocity: velocity}} -> vector(velocity)
        _missing -> vector(Map.get(socket_before_action.assigns, :velocity_px_per_second, [0, 0]))
      end

    speeds = runtime_get(socket, :speeds, %{})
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

    socket = update_runtime(socket, %{speeds: Map.put(speeds, target, speed)})
    socket = put_runtime_position(socket, target, target_config, current_position)
    action_states = runtime_get(socket, :states, %{})

    action_states =
      case Map.get(action_states, target) do
        %{velocity: _velocity} = state ->
          Map.put(action_states, target, Map.put(state, :velocity, next_velocity))

        _missing ->
          action_states
      end

    socket = update_runtime(socket, %{states: action_states})
    pursuits = runtime_get(socket, :pursuits, %{})

    if speed <= 0 or
         (current_position == target_position and vector_magnitude(next_velocity) == 0) do
      pursuits = Map.delete(pursuits, target)
      {update_runtime(socket, %{pursuits: pursuits}), current_position}
    else
      pursuit = %{
        position: current_position,
        target: target_position,
        target_velocity: next_velocity,
        bounds: bounds,
        speed: speed,
        updated_at: System.monotonic_time(:millisecond),
        position_assigns: position_assign_keys(target_config),
        timestamp_assign: Map.get(target_config, :timestamp_assign)
      }

      socket = update_runtime(socket, %{pursuits: Map.put(pursuits, target, pursuit)})

      socket =
        if runtime_get(socket, :pursuit_scheduled?, false) do
          socket
        else
          Process.send_after(self(), :lush_position_pursuit_tick, @pursuit_tick_ms)
          update_runtime(socket, %{pursuit_scheduled?: true})
        end

      {socket, current_position}
    end
  end

  defp current_server_position(socket, target, target_config, fallback) do
    case position_assign_keys(target_config) do
      [x_key, y_key] ->
        case {Map.get(socket.assigns, x_key), Map.get(socket.assigns, y_key)} do
          {x, y} when is_number(x) and is_number(y) ->
            [x, y]

          _invalid_assigns ->
            private_position(socket, target) || action_state_position(socket, target, fallback)
        end

      _without_mapping ->
        private_position(socket, target) ||
          action_state_position(socket, target, Map.get(target_config, :position, fallback))
    end
  end

  defp action_state_position(socket, target, fallback) do
    case Map.get(runtime_get(socket, :states, %{}), target) do
      %{position: [x, y]} when is_number(x) and is_number(y) -> [x, y]
      _missing_position -> fallback
    end
  end

  defp position_assign_keys(target_config) do
    case Map.get(target_config, :position_assigns) do
      [x_key, y_key] when is_atom(x_key) and is_atom(y_key) -> [x_key, y_key]
      _without_mapping -> nil
    end
  end

  defp put_runtime_position(socket, target, target_config, [x, y] = position) do
    socket =
      case position_assign_keys(target_config) do
        [x_key, y_key] when is_atom(x_key) and is_atom(y_key) ->
          socket
          |> assign(x_key, x)
          |> assign(y_key, y)

        _without_mapping ->
          put_private_position(socket, target, position)
      end

    action_states = runtime_get(socket, :states, %{})

    case Map.get(action_states, target) do
      %{position: _previous_position} = action_state ->
        action_states = Map.put(action_states, target, Map.put(action_state, :position, position))
        socket = update_runtime(socket, %{states: action_states})
        state = Map.fetch!(action_states, target)

        put_render_sample(
          socket,
          target,
          position,
          state.velocity,
          state.timestamp,
          state.id,
          Map.get(state, :course),
          if(state.velocity == [0, 0], do: :idle, else: :moving)
        )

      _missing_state ->
        socket
    end
  end

  defp private_position(socket, target) do
    case Map.get(runtime_get(socket, :positions, %{}), target) do
      [x, y] when is_number(x) and is_number(y) -> [x, y]
      _missing_position -> nil
    end
  end

  defp put_private_position(socket, target, position) do
    positions = Map.put(runtime_get(socket, :positions, %{}), target, position)
    update_runtime(socket, %{positions: positions})
  end

  defp runtime(socket), do: Map.get(socket.private, @runtime_key, %{})

  defp initialize_render_state(socket, render_assign) do
    targets =
      Map.get(
        socket.assigns,
        :action_targets,
        Map.get(socket.assigns, :lush_action_targets, %{})
      )

    now = System.monotonic_time(:millisecond)

    {positions, render} =
      Enum.reduce(targets, {%{}, %{}}, fn {target, config}, {positions, render} ->
        case Map.get(config, :position) do
          [x, y] = position when is_number(x) and is_number(y) ->
            velocity = valid_vector_or(Map.get(config, :velocity), [0.0, 0.0])
            sample = render_sample(position, velocity, now, nil, nil, :idle, 0)
            {Map.put(positions, target, position), Map.put(render, target, sample)}

          _missing_position ->
            {positions, render}
        end
      end)

    socket =
      update_runtime(socket, %{
        positions: Map.merge(positions, runtime_get(socket, :positions, %{}))
      })

    current = Map.get(socket.assigns, render_assign, %{})
    assign(socket, render_assign, Map.merge(render, current))
  end

  defp render_sample(position, velocity, timestamp, action_id, course, phase, updates) do
    %{
      position: position,
      velocity: %{x: Enum.at(velocity, 0), y: Enum.at(velocity, 1)},
      sampled_at: timestamp,
      action_id: action_id,
      action_course: if(course, do: ActionCourse.to_json_map(course)),
      phase: phase,
      updates: updates
    }
  end

  defp valid_vector_or(value, fallback) do
    case validate_vector(value) do
      {:ok, vector} -> vector
      _invalid_vector -> fallback
    end
  end

  defp put_render_sample(socket, target, position, velocity, timestamp, action_id, course, phase) do
    render_assign = runtime_get(socket, :render_assign, @default_render_assign)
    current = Map.get(Map.get(socket.assigns, render_assign, %{}), target, %{})
    updates = Map.get(current, :updates, 0) + 1

    render =
      Map.put(
        Map.get(socket.assigns, render_assign, %{}),
        target,
        render_sample(position, velocity, timestamp, action_id, course, phase, updates)
      )

    assign(socket, render_assign, render)
  end

  defp runtime_get(socket, key, default),
    do: Map.get(runtime(socket), key, default)

  defp update_runtime(socket, values) do
    runtime = Map.merge(runtime(socket), values)
    %{socket | private: Map.put(socket.private, @runtime_key, runtime)}
  end

  defp configured_velocity(request, config) do
    speed = Map.get(config, :speed_px_per_second, Map.get(config, :base_speed))

    case {Map.get(request, :requested_velocity), speed} do
      {[x, y], speed} when is_number(x) and is_number(y) and is_number(speed) and speed > 0 ->
        magnitude = :math.sqrt(x * x + y * y)

        if magnitude > 0,
          do: {:ok, [x / magnitude * speed, y / magnitude * speed]},
          else: {:error, :zero_velocity}

      {_requested, _speed} ->
        case Map.get(config, :velocity) do
          velocity -> validate_vector(velocity)
        end
    end
  end

  defp configured_origin(socket, request, target, config, now) do
    previous = Map.get(runtime_get(socket, :states, %{}), target)

    origin =
      Map.get(request, :requested_position) ||
        if(previous, do: sample_action_state(previous, now).position) ||
        private_position(socket, target) || Map.get(config, :position)

    with {:ok, origin} <- validate_vector(origin) do
      {:ok, clamp_config_position(origin, Map.get(config, :bounds))}
    end
  end

  defp action_timestamp(socket, target) do
    now = System.monotonic_time(:millisecond)

    case Map.get(runtime_get(socket, :states, %{}), target) do
      %{timestamp: previous} when is_number(previous) -> max(now, previous + 1)
      _no_previous_action -> now
    end
  end

  defp configured_action_course(id, timestamp, origin, velocity, config) do
    case Map.get(config, :action_course) do
      nil ->
        nil

      specification ->
        build_configured_action_course(id, timestamp, origin, velocity, config, specification)
    end
  end

  defp build_configured_action_course(id, timestamp, origin, velocity, config, specification) do
    axis = course_axis(Map.get(specification, :axis, :x))
    bounds = Map.get(config, :bounds)
    [minimum, maximum] = Enum.at(bounds, axis)
    direction = Enum.at(velocity, axis)
    first_endpoint = if direction >= 0, do: maximum, else: minimum
    second_endpoint = if direction >= 0, do: minimum, else: maximum
    speed = Map.get(config, :base_speed, Map.get(config, :speed_px_per_second))
    pause_ms = Map.get(specification, :pause_ms, 0)
    first = List.replace_at(origin, axis, first_endpoint)
    second = List.replace_at(origin, axis, second_endpoint)

    pause = if pause_ms > 0, do: [%{pause_ms: pause_ms}], else: []

    actions =
      [
        %{to: first, duration_ms: leg_duration(origin, first, speed)}
      ] ++
        pause ++
        [
          %{to: second, duration_ms: leg_duration(first, second, speed)}
        ] ++
        pause ++
        [%{to: origin, duration_ms: leg_duration(second, origin, speed)}]

    ActionCourse.new!(
      id: id,
      started_at: timestamp,
      origin: origin,
      actions: actions,
      repeat: true
    )
  end

  defp course_axis(:x), do: 0
  defp course_axis(:y), do: 1
  defp course_axis(axis) when axis in [0, 1], do: axis

  defp leg_duration([from_x, from_y], [to_x, to_y], speed) do
    distance = :math.sqrt((to_x - from_x) * (to_x - from_x) + (to_y - from_y) * (to_y - from_y))
    max(round(distance * 1_000 / speed), 1)
  end

  defp clamp_config_position(position, nil), do: position

  defp clamp_config_position(position, bounds),
    do: LushView.Reconciliation.clamp_position(position, bounds)

  defp put_active_action(socket, target, action_state) do
    states = Map.put(runtime_get(socket, :states, %{}), target, action_state)
    owners = Map.put(runtime_get(socket, :owners, %{}), target, action_state.id)
    positions = Map.put(runtime_get(socket, :positions, %{}), target, action_state.position)
    socket = update_runtime(socket, %{states: states, owners: owners, positions: positions})

    socket =
      put_render_sample(
        socket,
        target,
        action_state.position,
        action_state.velocity,
        action_state.timestamp,
        action_state.id,
        action_state.course,
        :moving
      )

    if action_state.velocity == [0, 0] and is_nil(action_state.course) do
      socket
    else
      schedule_action_tick(socket, action_state.tick_interval_ms)
    end
  end

  defp action_tick_interval(config) do
    case Map.get(config, :tick_interval_ms, @default_action_tick_interval_ms) do
      milliseconds when is_integer(milliseconds) and milliseconds > 0 -> milliseconds
      _invalid_interval -> @default_action_tick_interval_ms
    end
  end

  defp schedule_action_tick(socket, interval_ms) do
    current_interval = runtime_get(socket, :action_tick_interval_ms, nil)

    if is_nil(current_interval) or interval_ms < current_interval do
      if timer = runtime_get(socket, :action_tick_timer, nil), do: Process.cancel_timer(timer)
      timer = Process.send_after(self(), :lush_action_tick, interval_ms)

      update_runtime(socket, %{
        action_tick_scheduled?: true,
        action_tick_interval_ms: interval_ms,
        action_tick_timer: timer
      })
    else
      socket
    end
  end

  defp sample_action_state(state, now) do
    case Map.get(state, :course) do
      nil -> sample_linear_state(state, now)
      course -> ActionCourse.sample(course, now)
    end
  end

  defp sample_linear_state(state, now) do
    elapsed = max(now - state.timestamp, 0)
    bounds = Map.get(state, :bounds) || [[-1.0e308, 1.0e308], [-1.0e308, 1.0e308]]

    {position, velocity} =
      Enum.zip([state.position, state.velocity, bounds])
      |> Enum.map(fn {coordinate, speed, [minimum, maximum]} ->
        MotionVector.advance_bounded_px(coordinate, speed, elapsed, minimum, maximum)
      end)
      |> Enum.unzip()

    %{position: position, velocity: velocity, completed?: false}
  end

  @doc false
  def advance_actions(socket, now \\ System.monotonic_time(:millisecond), schedule? \\ true) do
    pursuits = runtime_get(socket, :pursuits, %{})

    {states, owners, positions, socket} =
      Enum.reduce(
        runtime_get(socket, :states, %{}),
        {%{}, runtime_get(socket, :owners, %{}), runtime_get(socket, :positions, %{}), socket},
        fn {target, state}, {states, owners, positions, socket} ->
          if Map.get(state, :action) == :linear do
            case Map.get(pursuits, target) do
              nil ->
                sample = sample_action_state(state, now)

                state =
                  Map.merge(state, %{
                    position: sample.position,
                    velocity: sample.velocity,
                    timestamp: now
                  })

                positions = Map.put(positions, target, sample.position)

                socket =
                  put_render_sample(
                    socket,
                    target,
                    sample.position,
                    sample.velocity,
                    now,
                    state.id,
                    Map.get(state, :course),
                    :moving
                  )

                socket = put_timestamp_assign(socket, state, now)
                {Map.put(states, target, state), owners, positions, socket}

              pursuit ->
                position = Map.get(positions, target, state.position)

                socket =
                  put_render_sample(
                    socket,
                    target,
                    position,
                    state.velocity,
                    state.timestamp,
                    state.id,
                    Map.get(state, :course),
                    :moving
                  )

                socket = put_timestamp_assign(socket, pursuit, state.timestamp)
                {Map.put(states, target, state), owners, positions, socket}
            end
          else
            {Map.put(states, target, state), owners, positions, socket}
          end
        end
      )

    socket =
      update_runtime(socket, %{
        states: states,
        owners: owners,
        positions: positions,
        action_tick_scheduled?: false,
        action_tick_interval_ms: nil,
        action_tick_timer: nil
      })

    interval =
      states
      |> Enum.filter(fn {target, state} ->
        Map.get(state, :action) == :linear and
          (Map.get(state, :velocity) != [0, 0] or not is_nil(Map.get(state, :course)) or
             Map.has_key?(pursuits, target))
      end)
      |> then(fn active_states ->
        case active_states do
          [] ->
            nil

          _ ->
            active_states
            |> Enum.map(fn {_target, state} ->
              Map.get(state, :tick_interval_ms, @default_action_tick_interval_ms)
            end)
            |> Enum.min()
        end
      end)

    if schedule? and interval, do: schedule_action_tick(socket, interval), else: socket
  end

  defp put_timestamp_assign(socket, source, timestamp) do
    case Map.get(source, :timestamp_assign) do
      key when is_atom(key) and not is_nil(key) -> assign(socket, key, timestamp)
      _without_timestamp_assign -> socket
    end
  end

  @doc false
  def advance_position_pursuits(
        socket,
        now \\ System.monotonic_time(:millisecond),
        schedule? \\ true
      ) do
    pursuits = runtime_get(socket, :pursuits, %{})
    action_states = runtime_get(socket, :states, %{})
    positions = runtime_get(socket, :positions, %{})

    {socket, pursuits, action_states, positions} =
      Enum.reduce(pursuits, {socket, %{}, action_states, positions}, fn {target, pursuit},
                                                                        {socket, pending, states,
                                                                         positions} ->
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

        {socket, positions} =
          case {pursuit.position_assigns, position} do
            {[_x_key, _y_key] = [x_key, y_key], [x, y]} ->
              {socket |> assign(x_key, x) |> assign(y_key, y), positions}

            {_without_mapping, [x, y]} ->
              {socket, Map.put(positions, target, [x, y])}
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
          {socket, pending, states, positions}
        else
          next_pursuit =
            pursuit
            |> Map.put(:position, position)
            |> Map.put(:target, projected_target)
            |> Map.put(:target_velocity, target_velocity)
            |> Map.put(:updated_at, now)

          {socket, Map.put(pending, target, next_pursuit), states, positions}
        end
      end)

    socket =
      update_runtime(socket, %{
        states: action_states,
        pursuits: pursuits,
        positions: positions,
        pursuit_scheduled?: false
      })

    if schedule? and map_size(pursuits) > 0 do
      Process.send_after(self(), :lush_position_pursuit_tick, @pursuit_tick_ms)
      update_runtime(socket, %{pursuit_scheduled?: true})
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
         {:ok, reconciliation_policy} <-
           validate_optional_policy(
             Map.get(params, "reconciliation_policy")
           ) do
      {:ok,
       %{
         id: id,
         action: :linear,
         target: target,
         requested_velocity: velocity,
         requested_position: requested_position,
         position_timestamp_ms: position_timestamp_ms,
         bounds: bounds,
         position_server_timestamp_ms: position_server_timestamp_ms,
         position_age_ms: position_age_ms,
         reconciliation_window_ms: reconciliation_window_ms,
         reconciliation_policy: reconciliation_policy
       }}
    end
  end

  defp validate_request(%{"id" => id, "action" => "stop", "target" => target} = params) do
    with {:ok, id} <- validate_id(id),
         {:ok, target} <- validate_target(target),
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
         {:ok, reconciliation_policy} <-
           validate_optional_policy(
             Map.get(params, "reconciliation_policy")
           ) do
      {:ok,
       %{
         id: id,
         action: :stop,
         target: target,
         requested_position: requested_position,
         position_timestamp_ms: position_timestamp_ms,
         bounds: bounds,
         position_server_timestamp_ms: position_server_timestamp_ms,
         position_age_ms: position_age_ms,
         reconciliation_window_ms: reconciliation_window_ms,
         reconciliation_policy: reconciliation_policy
       }}
    end
  end

  defp validate_request(%{"action" => action}) when action != "linear",
    do: {:error, "unsupported_action"}

  defp validate_request(_params), do: {:error, "invalid_request"}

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

  defp validate_optional_policy(nil), do: {:ok, nil}
  defp validate_optional_policy("client-responsive"), do: {:ok, :client_responsive}
  defp validate_optional_policy(_policy), do: {:error, "invalid_reconciliation_policy"}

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
