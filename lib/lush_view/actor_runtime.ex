defmodule LushView.ActorRuntime do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
  @moduledoc """
  Initializes and advances actor attributes independently of their renderer.

  Actor state is kept under `socket.private[:lush_view][:actors]` and scalar
  values are projected into the configured actor assign for LiveView tracking.
  """

  import Phoenix.Component, only: [assign: 3]
  import Phoenix.LiveView, only: [attach_hook: 4, push_event: 3]

  alias LushView.{ActionCourse, ActorSerial, Reconciliation}
  require Logger

  @runtime_key :lush_view
  @actors_key :actors
  @assign_key :actor_assign_name
  @sample_event "lush:actor_sample"
  @trigger_event "lush:control_trigger"
  @pointer_event "lush:control_pointer"
  @snapshot_event "lush:actor_snapshot"
  @clock_event "lush:clock_ping"
  @tick_message :lush_actor_tick
  @default_tick_interval_ms 100

  @doc false
  def on_mount(:default, _params, _session, socket), do: {:cont, attach(socket)}

  def on_mount(options, _params, _session, socket) when is_list(options),
    do: {:cont, attach(socket, options)}

  @doc false
  def attach(socket, options \\ []) when is_list(options) do
    runtime = runtime(socket)

    if Map.get(runtime, :actor_hooks_attached?, false) do
      socket
    else
      tick_interval =
        options
        |> Keyword.get(:tick_interval_ms, @default_tick_interval_ms)
        |> normalize_tick_interval!()

      socket =
        update_runtime(socket, %{
          actor_hooks_attached?: true,
          actor_tick_interval_ms: tick_interval
        })

      socket =
        attach_hook(socket, :lush_actor_sample, :handle_event, fn event, params, socket ->
          handle_event(event, params, socket)
        end)

      attach_hook(socket, :lush_actor_tick, :handle_info, fn
        @tick_message, socket ->
          {:halt, handle_tick(socket)}

        _message, socket ->
          {:cont, socket}
      end)
    end
  end

  @doc false
  def handle_event(@sample_event, params, socket) do
    handle_event_at(@sample_event, params, socket, System.monotonic_time(:millisecond))
  end

  def handle_event(@trigger_event, params, socket) do
    handle_event_at(@trigger_event, params, socket, System.monotonic_time(:millisecond))
  end

  def handle_event(@pointer_event, params, socket) do
    handle_event_at(@pointer_event, params, socket, System.monotonic_time(:millisecond))
  end

  def handle_event(@clock_event, _params, socket) do
    {:halt, %{server_time_ms: System.monotonic_time(:millisecond)}, socket}
  end

  def handle_event(_event, _params, socket), do: {:cont, socket}

  @doc false
  def handle_event_at(@sample_event, params, socket, now_ms) when is_map(params) do
    runtime = runtime(socket)
    actor_string = Map.get(params, "actor") || Map.get(params, :actor)

    case declared_actor(runtime, actor_string, param(params, :serial)) do
      nil ->
        {:halt, %{accepted: false}, socket}

      actor_name ->
        actor_state = get_in(runtime, [@actors_key, actor_name])

        with {:ok, socket, actor_state, _controlled?} <-
               apply_reported_control(params, actor_name, actor_state, socket, now_ms),
             {:ok, report} <- normalize_client_report(params, actor_state),
             {:ok, socket} <- reconcile(socket, actor_name, report, now_ms) do
          actor_state = get_in(runtime(socket), [@actors_key, actor_name])

          if client_authoritative?(actor_state.reconciliation) do
            {:halt, %{accepted: true, actor: actor_string}, socket}
          else
            sample = actor_sample(actor_state, now_ms, runtime(socket))
            {:halt, %{accepted: true, actor: actor_string, sample: sample}, socket}
          end
        else
          {:error, _reason, _socket} ->
            if client_authoritative?(actor_state.reconciliation) do
              {:halt, %{accepted: false, actor: actor_string}, socket}
            else
              {:halt,
               %{
                 accepted: false,
                 actor: actor_string,
                 sample: actor_sample(actor_state, now_ms, runtime(socket))
               }, socket}
            end

          _invalid_report ->
            if client_authoritative?(actor_state.reconciliation) do
              {:halt, %{accepted: false, actor: actor_string}, socket}
            else
              {:halt,
               %{
                 accepted: false,
                 actor: actor_string,
                 sample: actor_sample(actor_state, now_ms, runtime(socket))
               }, socket}
            end
        end
    end
  end

  def handle_event_at(@trigger_event, params, socket, now_ms)
      when is_map(params) and is_number(now_ms),
      do: trigger_control(params, socket, now_ms)

  def handle_event_at(@trigger_event, _params, socket, _now_ms),
    do: {:halt, %{accepted: false, reason: :invalid_control_trigger}, socket}

  def handle_event_at(@pointer_event, params, socket, now_ms)
      when is_map(params) and is_number(now_ms),
      do: pointer_control(params, socket, now_ms)

  def handle_event_at(@pointer_event, _params, socket, _now_ms),
    do: {:halt, %{accepted: false, reason: :invalid_control_pointer}, socket}

  def handle_event_at(@sample_event, _params, socket, _now_ms),
    do: {:halt, %{accepted: false}, socket}

  def handle_event_at(_event, _params, socket, _now_ms), do: {:cont, socket}

  defp valid_control_revision?(params, control),
    do: param(params, :revision, 0) == Map.get(control, :revision, 0)

  defp trigger_control(params, socket, now_ms) do
    runtime = runtime(socket)
    controls = Map.get(runtime, :controls, %{})
    control_name = find_named_key(controls, param(params, :control))
    input_index = normalize_control_input_index(param(params, :input_index))

    with control when is_map(control) <- Map.get(controls, control_name),
         true <- control.type == :trigger || {:error, :wrong_control_type},
         true <- Map.get(control, :enabled, true) || {:error, :control_disabled},
         true <- valid_control_revision?(params, control) || {:error, :stale_control},
         {:ok, index} <- input_index,
         true <- index > Map.get(control, :input_index, 0) || {:error, :stale_input_index},
         true <- not client_course_supplied?(params) || {:error, :client_course_not_allowed},
         courses when is_list(courses) and courses != [] <- Map.get(control, :courses),
         {actor_name, definition} <- Enum.at(courses, rem(index - 1, length(courses))),
         true <- valid_control_actor?(params, runtime, actor_name) || {:error, :stale_actor} do
      definition = Map.put(definition, :id, "#{control.course_id_prefix}-#{index}")

      if furthest_progress?(get_in(runtime(socket), [@actors_key, actor_name, :reconciliation])) do
        case prepare_furthest_course(socket, actor_name, definition, params, now_ms) do
          {:pending, next_socket, actor_state} ->
            next_socket = put_control_input_index(next_socket, control_name, control, index)
            next_socket = schedule_actor_tick(next_socket)
            control_reply(next_socket, actor_name, control_name, index, actor_state, now_ms, true)

          {:start, next_socket} ->
            next_socket = put_control_input_index(next_socket, control_name, control, index)

            start_trigger_course(
              next_socket,
              actor_name,
              control_name,
              index,
              definition,
              now_ms,
              true
            )

          {:error, reason, next_socket} ->
            rejected_control(next_socket, reason)
        end
      else
        next_socket = put_control_input_index(socket, control_name, control, index)

        start_trigger_course(
          next_socket,
          actor_name,
          control_name,
          index,
          definition,
          now_ms,
          false
        )
      end
    else
      nil -> rejected_control(socket, :unknown_control)
      {:error, reason} -> rejected_control(socket, reason)
      [] -> rejected_control(socket, :missing_trigger_courses)
      _invalid -> rejected_control(socket, :invalid_control_trigger)
    end
  rescue
    error in [ArgumentError, ArithmeticError, KeyError, FunctionClauseError] ->
      rejected_control(socket, :invalid_control_trigger, Exception.message(error))
  end

  defp start_trigger_course(
         socket,
         actor_name,
         control_name,
         index,
         definition,
         now_ms,
         furthest?
       ) do
    socket =
      if furthest?,
        do: put_furthest_progress_decision(socket, actor_name, definition.id, :server),
        else: socket

    case set_action_course(socket, actor_name, definition, now_ms) do
      {:ok, socket} ->
        actor_state = get_in(runtime(socket), [@actors_key, actor_name])
        control_reply(socket, actor_name, control_name, index, actor_state, now_ms)

      {:error, reason, _socket} ->
        rejected_control(socket, :invalid_action_course, reason)
    end
  end

  defp prepare_furthest_course(socket, actor_name, definition, params, now_ms) do
    actor_state = get_in(runtime(socket), [@actors_key, actor_name])

    case Map.get(actor_state, :pending_action_course) do
      %{definition: pending_definition} = pending ->
        preceding = param(params, :preceding_course)

        cond do
          is_nil(preceding) ->
            actor_state = %{actor_state | pending_action_course: nil}
            {:start, update_actor_state(socket, actor_name, actor_state)}

          param(preceding, :id) == pending_definition.id ->
            with {:ok, queued} <-
                   queued_furthest_transition(actor_state, pending, preceding, definition) do
              pending_queue = Map.get(pending, :queue, :queue.new())
              pending = %{pending | queue: :queue.in(queued, pending_queue)}
              actor_state = %{actor_state | pending_action_course: pending}
              {:pending, update_actor_state(socket, actor_name, actor_state), actor_state}
            else
              {:error, _} ->
                actor_state = %{actor_state | pending_action_course: nil}
                {:start, update_actor_state(socket, actor_name, actor_state)}
            end

          true ->
            actor_state = %{actor_state | pending_action_course: nil}
            {:start, update_actor_state(socket, actor_name, actor_state)}
        end

      nil ->
        socket = advance_actor(socket, actor_name, now_ms)
        actor_state = get_in(runtime(socket), [@actors_key, actor_name])
        preceding = param(params, :preceding_course)

        case {preceding, actor_state.active_course} do
          {nil, _course} ->
            {:start, socket}

          {%{} = preceding, %{id: course_id} = course} ->
            client_course_id = param(preceding, :id)
            requested_progress = param(preceding, :progress)
            server_progress = ActionCourse.progress(course)

            cond do
              client_course_id != course_id ->
                {:error, :invalid_course_progress, socket}

              not ActionCourse.valid_progress?(course, requested_progress) ->
                {:error, :invalid_course_progress, socket}

              not valid_requested_remaining?(course, requested_progress) ->
                {:error, :invalid_course_progress, socket}

              ActionCourse.compare_progress(requested_progress, server_progress) == :incomparable ->
                {:error, :invalid_course_progress, socket}

              ActionCourse.compare_progress(requested_progress, server_progress) != :ahead ->
                {:start, socket}

              same_course_step?(requested_progress, server_progress) ->
                case advance_course_to_requested_progress(actor_state, requested_progress, now_ms) do
                  {:ok, actor_state} ->
                    {:start, update_actor_state(socket, actor_name, actor_state)}

                  {:error, _reason} ->
                    {:error, :invalid_course_progress, socket}
                end

              true ->
                pending = %{
                  definition: definition,
                  progress: normalize_requested_progress!(requested_progress),
                  created_at: now_ms,
                  queue: :queue.new()
                }

                actor_state = %{actor_state | pending_action_course: pending}
                socket = update_actor_state(socket, actor_name, actor_state)
                {:pending, socket, actor_state}
            end

          {_preceding, _no_active_course} ->
            {:error, :invalid_course_progress, socket}
        end
    end
  end

  defp valid_requested_remaining?(course, requested_progress) do
    requested = normalize_requested_progress!(requested_progress)
    current = ActionCourse.progress(course)

    if (current && requested.cycle == current.cycle) and
         requested.step_index == current.step_index do
      current_step_elapsed = get_in(course, [:progress, :step_elapsed_ms]) || 0
      requested.remaining_ms <= current.remaining_ms + current_step_elapsed
    else
      true
    end
  end

  defp same_course_step?(first, second) do
    first = normalize_requested_progress!(first)
    second = normalize_requested_progress!(second)
    first.cycle == second.cycle and first.step_index == second.step_index
  end

  defp normalize_requested_progress!(progress) do
    %{
      cycle: param(progress, :cycle),
      step_index: param(progress, :step_index),
      remaining_ms: param(progress, :remaining_ms)
    }
  end

  defp advance_course_to_requested_progress(actor_state, requested_progress, now_ms) do
    course = actor_state.active_course
    values = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
    current = ActionCourse.progress(course)
    requested = normalize_requested_progress!(requested_progress)
    delta_ms = current.remaining_ms - requested.remaining_ms

    if delta_ms < 0 do
      {:error, :invalid_course_progress}
    else
      sample = advance_action_course_safely(course, values, course.progress.sampled_at + delta_ms)

      if Map.get(sample, :invalid_reason) do
        {:error, :invalid_course_progress}
      else
        {:ok, put_course_sample(actor_state, sample, now_ms)}
      end
    end
  end

  defp put_course_sample(actor_state, sample, sampled_at) do
    attributes =
      Map.new(actor_state.attributes, fn {name, state} ->
        value = Map.fetch!(sample.values, name)
        rate = Map.fetch!(sample.change_rates, name)
        {value, rate} = clamp_and_constrain(value, rate, state.boundaries)
        {name, %{state | value: value, change_rate: rate, sampled_at: sampled_at}}
      end)

    %{
      actor_state
      | attributes: attributes,
        active_course: sample.course,
        active_course_completed?: sample.completed?
    }
  end

  defp pointer_control(params, socket, now_ms) do
    runtime = runtime(socket)
    controls = Map.get(runtime, :controls, %{})
    control_name = find_named_key(controls, param(params, :control))
    input_index = normalize_control_input_index(param(params, :input_index))

    with control when is_map(control) <- Map.get(controls, control_name),
         true <- control.type == :mousemove || {:error, :wrong_control_type},
         true <- Map.get(control, :enabled, true) || {:error, :control_disabled},
         true <- valid_control_revision?(params, control) || {:error, :stale_control},
         {:ok, index} <- input_index,
         true <- index > Map.get(control, :input_index, 0) || {:error, :stale_input_index},
         [{actor_name, :vector, vector_name}] <- Map.get(control, :inputs, []),
         true <- valid_control_actor?(params, runtime, actor_name) || {:error, :stale_actor},
         %{vectors: vectors} <- get_in(runtime, [@actors_key, actor_name]),
         members when is_list(members) and length(members) == 2 <- Map.get(vectors, vector_name),
         {:ok, coordinates} <- pointer_coordinates(params, control.mode),
         {:ok, next_socket} <-
           apply_pointer_update(
             socket,
             control_name,
             control,
             actor_name,
             members,
             coordinates,
             index,
             now_ms
           ) do
      actor_state = get_in(runtime(next_socket), [@actors_key, actor_name])
      control_reply(next_socket, actor_name, control_name, index, actor_state, now_ms)
    else
      nil -> rejected_control(socket, :unknown_control)
      {:error, reason} -> rejected_control(socket, reason)
      _invalid -> rejected_control(socket, :invalid_control_pointer)
    end
  rescue
    error in [ArgumentError, ArithmeticError, KeyError, FunctionClauseError] ->
      rejected_control(socket, :invalid_control_pointer, Exception.message(error))
  end

  defp apply_pointer_update(
         socket,
         control_name,
         control,
         actor_name,
         members,
         coordinates,
         index,
         now_ms
       ) do
    socket = put_control_input_index(socket, control_name, control, index)
    socket = advance_actor(socket, actor_name, now_ms)
    actor_state = get_in(runtime(socket), [@actors_key, actor_name])

    case control.mode do
      :target ->
        targets =
          Enum.zip(members, coordinates)
          |> Map.new(fn {attribute, value} ->
            state = Map.fetch!(actor_state.attributes, attribute)
            {value, _rate} = clamp_and_constrain(value, 0, state.boundaries)
            {attribute, value}
          end)

        deltas =
          Map.new(targets, fn {attribute, target} ->
            {attribute, target - Map.fetch!(actor_state.attributes, attribute).value}
          end)

        distance =
          deltas
          |> Map.values()
          |> Enum.reduce(0, fn delta, sum -> sum + delta * delta end)
          |> :math.sqrt()

        cond do
          not finite_number?(distance) ->
            {:error, :invalid_pointer_coordinates}

          distance == 0 ->
            socket = publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms)
            {:ok, schedule_actor_tick(socket)}

          true ->
            actions =
              Enum.flat_map(members, fn attribute ->
                delta = Map.fetch!(deltas, attribute)

                if delta == 0 do
                  []
                else
                  multiplier = abs(delta) / distance
                  target = Map.fetch!(targets, attribute)
                  [LushView.Actor.attr_move(attribute, target(target), base_rate(multiplier))]
                end
              end)

            course = %{
              id: "#{control.course_id_prefix}-#{index}",
              repeat: false,
              steps: [ActionCourse.step(actions)]
            }

            case set_action_course(socket, actor_name, course, now_ms) do
              {:ok, next_socket} -> {:ok, next_socket}
              {:error, reason, _socket} -> {:error, reason}
            end
        end

      :displacement ->
        attributes =
          Enum.zip(members, coordinates)
          |> Enum.reduce(actor_state.attributes, fn {attribute, delta}, attributes ->
            state = Map.fetch!(attributes, attribute)
            {value, rate} = clamp_and_constrain(state.value + delta, 0, state.boundaries)

            Map.put(attributes, attribute, %{
              state
              | value: value,
                change_rate: rate,
                sampled_at: now_ms
            })
          end)

        actor_state = %{
          actor_state
          | attributes: attributes,
            active_course: nil,
            active_course_completed?: true,
            targets: Map.drop(actor_state.targets, members),
            target_change_rates: Map.drop(actor_state.target_change_rates, members),
            target_sampled_at: now_ms
        }

        socket = update_actor_state(socket, actor_name, actor_state)
        socket = publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms)
        {:ok, schedule_actor_tick(socket)}

      _other ->
        {:error, :invalid_pointer_mode}
    end
  end

  defp put_control_input_index(socket, control_name, control, index) do
    runtime = runtime(socket)
    controls = Map.put(runtime.controls, control_name, Map.put(control, :input_index, index))
    update_runtime(socket, %{controls: controls})
  end

  defp control_reply(
         socket,
         actor_name,
         control_name,
         index,
         actor_state,
         now_ms,
         pending? \\ false
       ) do
    reply = %{
      accepted: true,
      control: Atom.to_string(control_name),
      input_index: index,
      actor: actor_name,
      serial: actor_state.serial,
      sample: actor_sample(actor_state, now_ms, runtime(socket))
    }

    reply = if pending?, do: Map.put(reply, :pending, true), else: reply
    {:halt, reply, socket}
  end

  defp pointer_coordinates(params, :target),
    do: normalize_pointer_coordinates(param(params, :point))

  defp pointer_coordinates(params, :displacement),
    do: normalize_pointer_coordinates(param(params, :delta))

  defp pointer_coordinates(_params, _mode), do: {:error, :invalid_pointer_mode}

  defp normalize_pointer_coordinates([x, y]) do
    if finite_number?(x) and finite_number?(y),
      do: {:ok, [x, y]},
      else: {:error, :invalid_pointer_coordinates}
  end

  defp normalize_pointer_coordinates(_coordinates), do: {:error, :invalid_pointer_coordinates}

  defp normalize_control_input_index(index) when is_integer(index) and index > 0, do: {:ok, index}

  defp normalize_control_input_index(index) when is_binary(index) do
    case Integer.parse(index) do
      {value, ""} when value > 0 -> {:ok, value}
      _invalid -> {:error, :invalid_input_index}
    end
  end

  defp normalize_control_input_index(_index), do: {:error, :invalid_input_index}

  defp client_course_supplied?(params),
    do:
      Enum.any?([:course, :origin_values, :started_at_ms], fn key ->
        Map.has_key?(params, Atom.to_string(key)) or Map.has_key?(params, key)
      end)

  defp rejected_control(socket, reason, detail \\ nil) do
    reply = %{accepted: false, reason: reason}
    reply = if is_nil(detail), do: reply, else: Map.put(reply, :detail, detail)
    {:halt, reply, socket}
  end

  @doc false
  def initialize(
        socket,
        %{actors: actors, controls: controls} = config,
        assign_name,
        sampled_at \\ System.monotonic_time(:millisecond)
      )
      when is_atom(assign_name) and not is_nil(assign_name) and is_number(sampled_at) do
    session = ActorSerial.session()

    {actor_states, serial_counter} =
      actors
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map_reduce(0, fn {name, actor_config}, counter ->
        counter = counter + 1

        {{name,
          remember_state(
            nil,
            build_actor_state(
              name,
              actor_config,
              sampled_at,
              ActorSerial.server(session, counter)
            )
          )}, counter}
      end)

    actor_states = Map.new(actor_states)

    controls =
      Map.new(controls, fn {name, control} ->
        control = Map.put_new(control, :enabled, true)

        if control.type in [:trigger, :mousemove] do
          prefix = "lush-control-#{System.unique_integer([:positive, :monotonic])}"
          {name, Map.merge(control, %{input_index: 0, course_id_prefix: prefix})}
        else
          {name, control}
        end
      end)

    socket =
      update_runtime(socket, %{
        @actors_key => actor_states,
        @assign_key => assign_name,
        actor_assign_keys: Map.get(config, :assign_keys, %{}),
        actor_session: session,
        actor_serial_counter: serial_counter,
        actor_tick_index: build_actor_tick_index(actor_states),
        controls: controls,
        actor_control_index: build_actor_control_index(controls),
        control_contributions: %{},
        actor_contribution_index: %{}
      })

    socket =
      if Phoenix.LiveView.connected?(socket),
        do: push_runtime_event(socket, "lush:actor_runtime_initialized", %{session: session}),
        else: socket

    socket = publish_actor_snapshots(socket, actor_states, sampled_at, true)
    schedule_actor_tick(socket)
  end

  defp build_actor_state(actor_name, actor_config, sampled_at, serial) do
    attributes =
      Map.new(actor_config.attributes, fn {attribute, definition} ->
        {attribute,
         %{
           value: Map.fetch!(definition, :value),
           change_rate: Map.get(definition, :change_rate) || 0,
           uncontrolled_change_rate: Map.get(definition, :change_rate) || 0,
           change_rate_base: Map.get(definition, :change_rate_base),
           boundaries: Map.get(definition, :boundaries),
           on_boundary: Map.get(definition, :on_boundary, :clamp),
           sampled_at: sampled_at
         }}
      end)

    {active_course, attributes, course_completed?} =
      case Map.get(actor_config, :initial_course) do
        nil ->
          {nil, attributes, false}

        definition ->
          course =
            case ActionCourse.start_course(
                   definition,
                   actor_config.attributes,
                   sampled_at,
                   actor_config.vectors
                 ) do
              {:ok, course} ->
                course

              {:error, reason} ->
                raise ArgumentError,
                      "invalid initial action course for actor #{inspect(actor_name)}: #{reason}"
            end

          values = Map.new(attributes, fn {name, state} -> {name, state.value} end)
          sample = advance_action_course_safely(course, values, sampled_at)
          invalid? = not is_nil(Map.get(sample, :invalid_reason))

          attributes =
            Map.new(attributes, fn {name, state} ->
              {name,
               %{
                 state
                 | value: Map.fetch!(sample.values, name),
                   change_rate: Map.fetch!(sample.change_rates, name)
               }}
            end)

          {if(invalid?, do: nil, else: sample.course), attributes, sample.completed? or invalid?}
      end

    %{
      name: actor_name,
      serial: serial,
      attributes: attributes,
      vectors:
        Map.new(actor_config.vectors, fn {name, dimensions} ->
          {name, Tuple.to_list(dimensions)}
        end),
      targets: %{},
      target_change_rates: %{},
      target_sampled_at: nil,
      last_client_sampled_at: nil,
      last_received_sampled_at: nil,
      last_compared_sampled_at: nil,
      seen_client_samples: [],
      temporal_history: [],
      last_comparison: nil,
      reconciliation: Map.get(actor_config, :reconciliation),
      correction: Map.get(actor_config, :correction),
      extrapolation: Map.get(actor_config, :extrapolation),
      active_course: active_course,
      active_course_completed?: course_completed?,
      pending_action_course: nil,
      furthest_progress_decision: nil
    }
  end

  @doc "Creates a single actor without changing any other actor or marking assigns dirty."
  def create_actor(socket, actor_id, options, now_ms \\ System.monotonic_time(:millisecond)) do
    id = LushView.Actor.actor_id!(actor_id)
    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})
    assign_name = Map.get(runtime, @assign_key)
    current = Map.get(socket.assigns, assign_name, %{})

    cond do
      is_nil(assign_name) ->
        {:error, :not_initialized, socket}

      Map.has_key?(actors, id) ->
        Logger.warning(
          "LushView rejected creation of actor #{inspect(id)} because that ID is already in use"
        )

        {:error, :actor_exists, socket}

      Map.has_key?(current, id) ->
        {:error, :actor_assign_exists, socket}

      true ->
        config = LushView.Actor.validate!(actors: [{id, options}]).actors[id]
        counter = Map.fetch!(runtime, :actor_serial_counter) + 1
        serial = ActorSerial.server(Map.fetch!(runtime, :actor_session), counter)
        actor = remember_state(nil, build_actor_state(id, config, now_ms, serial))
        metadata = %{name: id, serial: serial, config: config, controls: %{}}

        socket =
          put_assign_silently(socket, assign_name, Map.put(current, id, %{__lush__: metadata}))

        socket =
          update_runtime(socket, %{
            @actors_key => Map.put(actors, id, actor),
            actor_serial_counter: counter,
            actor_tick_index:
              update_actor_tick_index(
                Map.get(runtime, :actor_tick_index, MapSet.new()),
                id,
                actor
              ),
            actor_assign_keys: Map.put(Map.get(runtime, :actor_assign_keys, %{}), id, id)
          })

        socket =
          project_actor_samples(
            socket,
            assign_name,
            Map.fetch!(socket.assigns, assign_name),
            %{id => actor},
            now_ms,
            true
          )

        socket = send_actor_snapshot(socket, id, actor, now_ms)
        {:ok, schedule_actor_tick(socket)}
    end
  end

  @doc "Destroys one actor, its course and its control contributions."
  def destroy_actor(socket, actor_id) do
    id = LushView.Actor.actor_id!(actor_id)
    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})

    case Map.get(actors, id) do
      nil ->
        {:error, :unknown_actor, socket}

      actor ->
        control_index = Map.get(runtime, :actor_control_index, %{})
        control_names = Map.get(control_index, id, MapSet.new())

        {controls, peers} =
          Enum.reduce(control_names, {Map.get(runtime, :controls, %{}), MapSet.new()}, fn name,
                                                                                          {controls,
                                                                                           peers} ->
            control = Map.fetch!(controls, name)

            peers =
              Enum.reduce(control_actor_names(control), peers, fn owner, acc ->
                if owner == id, do: acc, else: MapSet.put(acc, owner)
              end)

            control =
              control
              |> Map.update(:inputs, [], &Enum.reject(&1, fn {owner, _, _} -> owner == id end))
              |> then(fn c ->
                if Map.has_key?(c, :courses),
                  do:
                    Map.update!(c, :courses, &Enum.reject(&1, fn {owner, _} -> owner == id end)),
                  else: c
              end)
              |> Map.update(:revision, 1, &(&1 + 1))

            {Map.put(controls, name, control), peers}
          end)

        contribution_index = Map.get(runtime, :actor_contribution_index, %{})
        contribution_keys = Map.get(contribution_index, id, MapSet.new())

        contributions =
          Map.drop(
            Map.get(runtime, :control_contributions, %{}),
            MapSet.to_list(contribution_keys)
          )

        assign_name = Map.fetch!(runtime, @assign_key)
        keys = Map.get(runtime, :actor_assign_keys, %{})
        assign_key = Map.get(keys, id, id)
        current = Map.fetch!(socket.assigns, assign_name) |> Map.delete(assign_key)
        socket = put_assign_silently(socket, assign_name, current)

        socket =
          update_runtime(socket, %{
            @actors_key => Map.delete(actors, id),
            actor_tick_index:
              MapSet.delete(Map.get(runtime, :actor_tick_index, MapSet.new()), id),
            controls: controls,
            actor_control_index: Map.delete(control_index, id),
            control_contributions: contributions,
            actor_contribution_index: Map.delete(contribution_index, id),
            actor_assign_keys: Map.delete(keys, id),
            furthest_progress_decisions:
              Map.delete(Map.get(runtime, :furthest_progress_decisions, %{}), id)
          })

        socket =
          Enum.reduce(peers, socket, fn peer, acc ->
            case Map.get(Map.fetch!(runtime(acc), @actors_key), peer) do
              nil ->
                acc

              state ->
                key = Map.get(Map.get(runtime(acc), :actor_assign_keys, %{}), peer, peer)
                values = Map.fetch!(acc.assigns, assign_name)

                values =
                  update_in(values, [Access.key(key), :__lush__], fn metadata ->
                    Map.put(metadata, :controls, actor_controls(runtime(acc), peer))
                  end)

                acc = put_assign_silently(acc, assign_name, values)

                if Phoenix.LiveView.connected?(acc) do
                  push_runtime_event(acc, "lush:actor_controls", %{
                    actor: peer,
                    serial: state.serial,
                    controls:
                      serializable_controls(actor_controls(runtime(acc), peer), runtime(acc)),
                    control_inputs: control_input_snapshot(runtime(acc), state)
                  })
                else
                  acc
                end
            end
          end)

        socket =
          if Phoenix.LiveView.connected?(socket),
            do:
              push_runtime_event(socket, "lush:actor_removed", %{
                actor: id,
                serial: actor.serial
              }),
            else: socket

        {:ok, stop_actor_tick_if_idle(socket)}
    end
  end

  defp stop_actor_tick_if_idle(socket) do
    runtime = runtime(socket)
    timer = Map.get(runtime, :actor_tick_timer)

    if is_reference(timer) and not actor_tick_active?(runtime) do
      case Process.cancel_timer(timer) do
        false -> socket
        _ -> update_runtime(socket, %{actor_tick_scheduled?: false, actor_tick_timer: nil})
      end
    else
      socket
    end
  end

  defp push_runtime_event(socket, event, payload) do
    payload = if is_binary(socket.id), do: Map.put(payload, :view_id, socket.id), else: payload
    push_event(socket, event, payload)
  end

  defp put_assign_silently(socket, name, value),
    do: %{socket | assigns: Map.put(socket.assigns, name, value)}

  defp send_actor_snapshot(socket, id, actor, now_ms) do
    if Phoenix.LiveView.connected?(socket),
      do:
        push_runtime_event(
          socket,
          @snapshot_event,
          Map.put(actor_snapshot(id, actor, now_ms, runtime(socket)), :created, true)
        ),
      else: socket
  end

  @doc "Applies a validated input and recomputes rates from all active control contributions."
  def apply_control_input(
        socket,
        control_name,
        binding,
        input,
        now_ms \\ System.monotonic_time(:millisecond)
      )

  def apply_control_input(
        socket,
        control_name,
        {actor_name, kind, target_name},
        input,
        now_ms
      )
      when is_atom(control_name) and (is_atom(actor_name) or is_binary(actor_name)) and
             kind in [:attribute, :vector] and
             is_atom(target_name) and is_number(now_ms) do
    binding = {LushView.Actor.actor_id!(actor_name), kind, target_name}
    do_apply_control_input(socket, control_name, binding, input, now_ms, true)
  end

  def apply_control_input(_socket, _control, _binding, _input, _now_ms),
    do: raise(ArgumentError, "invalid actor control input")

  defp do_apply_control_input(
         socket,
         control_name,
         {actor_name, kind, target_name} = binding,
         input,
         now_ms,
         publish?
       ) do
    runtime = runtime(socket)
    control = Map.get(runtime, :controls, %{}) |> Map.get(control_name)
    actor_state = get_in(runtime, [@actors_key, actor_name])

    with %{} = control <- control || {:error, :unknown_control},
         true <- Map.get(control, :enabled, true) || {:error, :control_disabled},
         true <- binding in Map.get(control, :inputs, []) || {:error, :unbound_control_input},
         %{attributes: _attributes} = actor_state <- actor_state || {:error, :unknown_actor},
         {:ok, contribution} <- normalize_control_input(actor_state, kind, target_name, input) do
      if match?(%{kind: :attribute_delta}, contribution) do
        socket = advance_actor(socket, actor_name, now_ms)
        actor_state = get_in(runtime(socket), [@actors_key, actor_name])
        state = Map.fetch!(actor_state.attributes, target_name)

        {value, rate} =
          clamp_and_constrain(
            state.value + contribution.delta,
            state.change_rate,
            state.boundaries
          )

        attributes =
          Map.put(actor_state.attributes, target_name, %{
            state
            | value: value,
              change_rate: rate,
              sampled_at: now_ms
          })

        actor_state = %{
          actor_state
          | attributes: attributes,
            active_course: nil,
            active_course_completed?: true,
            targets: Map.delete(actor_state.targets, target_name),
            target_change_rates: Map.delete(actor_state.target_change_rates, target_name),
            target_sampled_at: now_ms
        }

        socket = update_actor_state(socket, actor_name, actor_state)

        socket =
          if publish?,
            do: publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms),
            else: update_actor_assign(socket, %{actor_name => actor_state}, now_ms)

        {:ok, schedule_actor_tick(socket)}
      else
        contribution_key = {control_name, actor_name, kind, target_name}

        contributions =
          Map.put(Map.get(runtime, :control_contributions, %{}), contribution_key, contribution)

        actor_contributions =
          runtime
          |> indexed_actor_contributions(actor_name)
          |> Map.new()
          |> Map.put(contribution_key, contribution)

        case control_rates_for_actor(actor_state, actor_contributions) do
          {:error, reason} ->
            {:error, reason, socket}

          {:ok, rates} ->
            socket = advance_actor(socket, actor_name, now_ms)
            runtime = runtime(socket)
            actor_state = get_in(runtime, [@actors_key, actor_name])
            actor_state = apply_control_rates(actor_state, rates)
            controlled_attributes = Map.keys(rates)

            actor_state = %{
              actor_state
              | targets: Map.drop(actor_state.targets, controlled_attributes),
                target_change_rates:
                  Map.drop(actor_state.target_change_rates, controlled_attributes),
                target_sampled_at: now_ms
            }

            socket = update_actor_state(socket, actor_name, actor_state)

            contribution_index =
              Map.update(
                Map.get(runtime, :actor_contribution_index, %{}),
                actor_name,
                MapSet.new([contribution_key]),
                &MapSet.put(&1, contribution_key)
              )

            socket =
              update_runtime(socket, %{
                control_contributions: contributions,
                actor_contribution_index: contribution_index
              })

            socket =
              if publish?,
                do: publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms),
                else: update_actor_assign(socket, %{actor_name => actor_state}, now_ms)

            {:ok, schedule_actor_tick(socket)}
        end
      end
    else
      {:error, reason} -> {:error, reason, socket}
      false -> {:error, :control_unavailable, socket}
      nil -> {:error, :unknown_actor, socket}
      _invalid -> {:error, :invalid_control_input, socket}
    end
  end

  @doc "Changes whether a configured control may produce new inputs."
  def set_control_enabled(socket, control_name, enabled)
      when is_atom(control_name) and is_boolean(enabled) do
    runtime = runtime(socket)

    case Map.fetch(Map.get(runtime, :controls, %{}), control_name) do
      {:ok, control} ->
        controls = Map.put(runtime.controls, control_name, Map.put(control, :enabled, enabled))
        socket = update_runtime(socket, %{controls: controls})

        actors =
          control_actor_names(control)
          |> Enum.uniq()
          |> Map.new(fn actor_name ->
            {actor_name, get_in(runtime(socket), [@actors_key, actor_name])}
          end)
          |> Enum.reject(fn {_actor_name, actor_state} -> is_nil(actor_state) end)
          |> Map.new()

        socket = publish_actor_snapshots(socket, actors, System.monotonic_time(:millisecond))

        socket =
          if Phoenix.LiveView.connected?(socket) do
            Enum.reduce(actors, socket, fn {actor, state}, socket ->
              runtime = runtime(socket)

              push_runtime_event(socket, "lush:actor_controls", %{
                actor: actor,
                serial: state.serial,
                controls: serializable_controls(actor_controls(runtime, actor), runtime),
                control_inputs: control_input_snapshot(runtime, state)
              })
            end)
          else
            socket
          end

        {:ok, socket}

      :error ->
        {:error, :unknown_control, socket}
    end
  end

  def set_control_enabled(socket, _control_name, _enabled),
    do: {:error, :invalid_control_availability, socket}

  defp normalize_control_input(actor_state, :vector, vector_name, fractions)
       when is_map(fractions) do
    case Map.fetch(actor_state.vectors, vector_name) do
      :error ->
        {:error, :unknown_vector}

      {:ok, members} ->
        with {:ok, fractions} <- normalize_vector_fractions(fractions, members) do
          {:ok, %{kind: :vector, name: vector_name, members: members, fractions: fractions}}
        end
    end
  end

  defp normalize_control_input(actor_state, :attribute, attribute, {:delta, delta}) do
    if Map.has_key?(actor_state.attributes, attribute) and finite_number?(delta),
      do: {:ok, %{kind: :attribute_delta, name: attribute, delta: delta}},
      else: {:error, :invalid_delta}
  end

  defp normalize_control_input(actor_state, :attribute, attribute, change_rate) do
    case Map.get(actor_state.attributes, attribute) do
      nil ->
        {:error, :unknown_attribute}

      _state ->
        if finite_number?(change_rate),
          do: {:ok, %{kind: :attribute, name: attribute, change_rate: change_rate}},
          else: {:error, :invalid_change_rate}
    end
  end

  defp normalize_control_input(_actor_state, _kind, _name, _input),
    do: {:error, :invalid_control_input}

  defp normalize_vector_fractions(fractions, members) do
    normalized =
      Enum.reduce_while(fractions, {:ok, %{}}, fn {raw_name, fraction}, {:ok, acc} ->
        case declared_attribute_name(members, raw_name) do
          nil ->
            {:halt, {:error, :unknown_vector_attribute}}

          name when is_map_key(acc, name) ->
            {:halt, {:error, :duplicate_vector_attribute}}

          name ->
            if finite_number?(fraction),
              do: {:cont, {:ok, Map.put(acc, name, fraction)}},
              else: {:halt, {:error, :invalid_vector_fraction}}
        end
      end)

    with {:ok, partial} <- normalized do
      complete = Map.new(members, fn name -> {name, Map.get(partial, name, 0)} end)
      {:ok, complete}
    end
  end

  defp declared_attribute_name(attributes, name) when is_atom(name),
    do: if(name in attributes, do: name)

  defp declared_attribute_name(attributes, name) when is_binary(name),
    do: Enum.find(attributes, &(Atom.to_string(&1) == name))

  defp declared_attribute_name(_attributes, _name), do: nil

  defp control_rates_for_actor(actor_state, actor_contributions) do
    vector_contributions =
      Enum.filter(actor_contributions, fn {{_control, _actor, _kind, _name}, input} ->
        input.kind == :vector
      end)

    attribute_contributions =
      Enum.filter(actor_contributions, fn {{_control, _actor, _kind, _name}, input} ->
        input.kind == :attribute
      end)

    vector_rates =
      vector_contributions
      |> Enum.group_by(fn {{_control, _actor, _kind, name}, _input} -> name end)
      |> Enum.reduce_while({:ok, %{}}, fn {vector_name, entries}, {:ok, rates} ->
        members = hd(entries) |> elem(1) |> Map.fetch!(:members)

        fractions =
          Enum.reduce(entries, Map.new(members, &{&1, 0}), fn {_key, input}, acc ->
            Map.merge(acc, input.fractions, fn _name, a, b -> a + b end)
          end)

        magnitude =
          fractions |> Map.values() |> Enum.map(&(&1 * &1)) |> Enum.sum() |> :math.sqrt()

        fractions =
          if magnitude > 1,
            do: Map.new(fractions, fn {name, value} -> {name, value / magnitude} end),
            else: fractions

        rates_for_vector =
          Map.new(fractions, fn {name, fraction} ->
            {name, fraction * Map.fetch!(actor_state.attributes, name).change_rate_base}
          end)

        case merge_disjoint_rates(rates, rates_for_vector, {:overlapping_vectors, vector_name}) do
          {:ok, rates} -> {:cont, {:ok, rates}}
          {:error, reason} -> {:halt, {:error, reason}}
        end
      end)

    with {:ok, vector_rates} <- vector_rates do
      Enum.reduce_while(attribute_contributions, {:ok, vector_rates}, fn {{_control, _actor,
                                                                           _kind, name}, input},
                                                                         {:ok, rates} ->
        if Map.has_key?(rates, name) do
          {:halt, {:error, {:overlapping_control_inputs, name}}}
        else
          {:cont, {:ok, Map.put(rates, name, input.change_rate)}}
        end
      end)
    end
  end

  defp merge_disjoint_rates(acc, addition, error) do
    case Enum.find(Map.keys(addition), &Map.has_key?(acc, &1)) do
      nil -> {:ok, Map.merge(acc, addition)}
      name -> {:error, {error, name}}
    end
  end

  defp apply_control_rates(actor_state, rates) do
    attributes =
      Enum.reduce(rates, actor_state.attributes, fn {name, contribution}, attributes ->
        state = Map.fetch!(attributes, name)
        combined = state.uncontrolled_change_rate + contribution
        {_value, effective_rate} = clamp_and_constrain(state.value, combined, state.boundaries)
        Map.put(attributes, name, %{state | change_rate: effective_rate})
      end)

    %{actor_state | attributes: attributes}
  end

  @doc "Advances every actor attribute to `now_ms` and projects its scalar value."
  def advance(socket, now_ms \\ System.monotonic_time(:millisecond)) when is_number(now_ms),
    do: advance(socket, now_ms, true)

  @doc "Replaces an actor's active action course, starting from its current values."
  def set_action_course(
        socket,
        actor_name,
        definition,
        now_ms \\ System.monotonic_time(:millisecond)
      )

  def set_action_course(socket, actor_name, definition, now_ms)
      when (is_atom(actor_name) or is_binary(actor_name)) and is_map(definition) and
             is_number(now_ms) do
    actor_name = LushView.Actor.actor_id!(actor_name)
    actor_state = get_in(runtime(socket), [@actors_key, actor_name])

    case actor_state do
      %{attributes: _attributes} ->
        {projected_actor, _values} = advance_actor_attributes(actor_state, now_ms)
        origin = Map.new(projected_actor.attributes, fn {name, state} -> {name, state.value} end)

        course_attributes =
          Map.new(projected_actor.attributes, fn {name, state} ->
            {name, Map.merge(state, %{value: Map.fetch!(origin, name)})}
          end)

        case ActionCourse.start_course(definition, course_attributes, now_ms, actor_state.vectors) do
          {:ok, course} ->
            actor_state = %{
              projected_actor
              | active_course: course,
                active_course_completed?: false,
                pending_action_course: nil
            }

            socket = update_actor_state(socket, actor_name, actor_state)
            socket = publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms)
            {:ok, schedule_actor_tick(socket)}

          {:error, reason} ->
            {:error, reason, socket}
        end

      nil ->
        {:error, :unknown_actor, socket}
    end
  end

  def set_action_course(socket, _actor_name, _definition, _now_ms),
    do: {:error, :invalid_action_course, socket}

  defp advance(socket, now_ms, publish?) do
    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})

    {actors, tick_index} =
      Enum.reduce(actors, {%{}, MapSet.new()}, fn {actor_name, actor_state}, {actors, index} ->
        {advanced, _values} = advance_actor_attributes(actor_state, now_ms)
        actor_state = remember_state(actor_state, advanced)

        {Map.put(actors, actor_name, actor_state),
         update_actor_tick_index(index, actor_name, actor_state)}
      end)

    socket = update_runtime(socket, %{@actors_key => actors, actor_tick_index: tick_index})

    visible_actors =
      Map.filter(actors, fn {_actor_name, actor_state} ->
        is_nil(Map.get(actor_state, :pending_action_course))
      end)

    if publish? do
      {client_authoritative, publishable} =
        Enum.split_with(visible_actors, fn {_actor_name, actor_state} ->
          client_authoritative?(actor_state.reconciliation)
        end)

      socket = update_actor_assign(socket, Map.new(client_authoritative), now_ms)

      if publishable == [],
        do: socket,
        else: publish_actor_snapshots(socket, Map.new(publishable), now_ms)
    else
      update_actor_assign(socket, visible_actors, now_ms)
    end
  end

  defp advance_actor(socket, actor_name, now_ms) do
    case get_in(runtime(socket), [@actors_key, actor_name]) do
      nil ->
        socket

      actor_state ->
        {actor_state, _values} = advance_actor_attributes(actor_state, now_ms)
        update_actor_state(socket, actor_name, actor_state)
    end
  end

  @doc "Accepts a newer named client sample and applies the actor's reconciliation policy."
  def reconcile(socket, actor_name, report, now_ms \\ System.monotonic_time(:millisecond))

  def reconcile(socket, actor_name, report, now_ms)
      when (is_atom(actor_name) or is_binary(actor_name)) and is_map(report) and is_number(now_ms) do
    actor_name = LushView.Actor.actor_id!(actor_name)
    runtime = runtime(socket)
    actor_state = get_in(runtime, [@actors_key, actor_name])

    with %{attributes: attributes, vectors: vectors} = actor_state when is_map(actor_state) <-
           actor_state,
         {:ok, sampled_at} <- sample_time(report),
         :ok <- fresh_sample(actor_state, sampled_at),
         {:ok, values, change_rates} <- validate_report(report, attributes, vectors),
         {:ok, age_ms} <- sample_age_ms(report, now_ms) do
      comparison_time = Map.get(report, :position_server_timestamp_ms)
      comparison = compare_at(actor_state, comparison_time, now_ms, values)
      bounds = Map.new(attributes, fn {name, state} -> {name, state.boundaries} end)
      projected = advance_values(values, change_rates, bounds, age_ms)

      socket = advance_actor(socket, actor_name, now_ms)
      actor_state = get_in(runtime(socket), [@actors_key, actor_name])

      comparison =
        if comparison do
          local = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
          Map.put(comparison, :present, Reconciliation.compare(local, projected.values, vectors))
        end

      decisions =
        if comparison,
          do:
            Reconciliation.evaluate(
              comparison,
              actor_state.reconciliation,
              Map.new(attributes, fn {name, state} -> {name, state.change_rate_base || 0} end),
              remote_rates: change_rates
            ),
          else: %{}

      actor_state = %{
        actor_state
        | last_received_sampled_at:
            max(actor_state.last_received_sampled_at || sampled_at, sampled_at),
          seen_client_samples: Enum.take([sampled_at | actor_state.seen_client_samples], 256),
          last_comparison: comparison || actor_state.last_comparison,
          last_compared_sampled_at:
            if(comparison, do: sampled_at, else: actor_state.last_compared_sampled_at)
      }

      actor_state =
        cond do
          client_authoritative?(actor_state.reconciliation) ->
            attributes =
              Map.new(actor_state.attributes, fn {name, state} ->
                case Map.fetch(projected.values, name) do
                  {:ok, value} ->
                    rate = Map.fetch!(projected.change_rates, name)
                    {value, rate} = clamp_and_constrain(value, rate, state.boundaries)
                    {name, %{state | value: value, change_rate: rate, sampled_at: now_ms}}

                  :error ->
                    {name, state}
                end
              end)

            %{
              actor_state
              | attributes: attributes,
                targets: %{},
                target_change_rates: %{},
                target_sampled_at: nil,
                last_client_sampled_at: sampled_at
            }

          comparison != nil ->
            corrected =
              decisions
              |> Enum.filter(fn {_, action} -> action in [:correct, :settle] end)
              |> Enum.flat_map(fn {name, _} -> Map.fetch!(vectors, name) end)

            targets = Map.take(projected.values, corrected)
            rates = Map.take(projected.change_rates, corrected)

            %{
              actor_state
              | targets: targets,
                target_change_rates: rates,
                target_sampled_at: if(corrected != [], do: now_ms),
                last_client_sampled_at: sampled_at
            }

          true ->
            actor_state
        end

      socket = update_actor_state(socket, actor_name, actor_state)

      socket =
        if client_authoritative?(actor_state.reconciliation) do
          update_actor_assign(socket, %{actor_name => actor_state}, now_ms)
        else
          publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms)
        end

      {:ok, schedule_actor_tick(socket)}
    else
      nil -> {:error, :unknown_actor, socket}
      {:error, reason} -> {:error, reason, socket}
      _invalid_actor -> {:error, :unknown_actor, socket}
    end
  end

  def reconcile(socket, _actor_name, _report, _now_ms),
    do: {:error, :invalid_client_sample, socket}

  @doc "Advances named scalar values and effective rates for one elapsed interval."
  def advance_values(initial_values, change_rates, boundaries, elapsed_ms)
      when is_map(initial_values) and is_map(change_rates) and is_map(boundaries) and
             is_number(elapsed_ms) do
    elapsed_ms = max(elapsed_ms, 0)

    Enum.reduce(initial_values, %{values: %{}, change_rates: %{}}, fn {name, value}, result ->
      rate = Map.get(change_rates, name, 0)
      bounds = Map.get(boundaries, name)
      sample = advance_scalar(value, rate, bounds, elapsed_ms)

      %{
        values: Map.put(result.values, name, sample.value),
        change_rates: Map.put(result.change_rates, name, sample.change_rate)
      }
    end)
  end

  def advance_values(_initial_values, _change_rates, _boundaries, _elapsed_ms),
    do: raise(ArgumentError, "actor values, change rates and boundaries must be maps")

  defp advance_actor_attributes(actor_state, now_ms) do
    case Map.get(actor_state, :pending_action_course) do
      nil ->
        advance_actor_attributes_without_pending(actor_state, now_ms)

      pending ->
        advance_pending_action_course(actor_state, pending, now_ms)
    end
  end

  defp advance_actor_attributes_without_pending(actor_state, now_ms) do
    case Map.get(actor_state, :active_course) do
      nil ->
        advance_continuous_attributes(actor_state, now_ms)

      course ->
        cond do
          client_authoritative?(actor_state.reconciliation) ->
            actor_state = advance_course_cursor(actor_state, course, now_ms)
            advance_continuous_attributes(actor_state, now_ms)

          client_responsive?(actor_state.reconciliation) and
              map_size(Map.get(actor_state, :targets, %{})) > 0 ->
            actor_state = advance_course_cursor(actor_state, course, now_ms)
            advance_continuous_attributes(actor_state, now_ms)

          true ->
            advance_course_attributes(actor_state, course, now_ms)
        end
    end
  end

  defp advance_pending_action_course(actor_state, pending, now_ms) do
    course = actor_state.active_course

    preceding_course_id = Map.get(pending, :preceding_course_id)

    if preceding_course_id && preceding_course_id != course.id do
      complete_pending_action_course(actor_state, pending, now_ms, :invalid_course_progress)
    else
      advance_pending_course(actor_state, pending, now_ms, course)
    end
  end

  defp advance_pending_course(actor_state, pending, now_ms, course) do
    case ActionCourse.progress(course) do
      nil ->
        complete_pending_action_course(actor_state, pending, now_ms)

      server_progress ->
        case ActionCourse.compare_progress(pending.progress, server_progress) do
          :ahead ->
            case advance_one_progress_segment(actor_state, pending, server_progress) do
              {:ok, actor_state} ->
                next_progress = ActionCourse.progress(actor_state.active_course)

                if is_nil(next_progress) or
                     ActionCourse.compare_progress(pending.progress, next_progress) != :ahead do
                  rejection =
                    if (next_progress && same_course_step?(pending.progress, next_progress)) and
                         not valid_requested_remaining?(
                           actor_state.active_course,
                           pending.progress
                         ),
                       do: :invalid_course_progress

                  complete_pending_action_course(actor_state, pending, now_ms, rejection)
                else
                  {actor_state,
                   Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)}
                end

              {:error, _reason} ->
                complete_pending_action_course(
                  actor_state,
                  pending,
                  now_ms,
                  :invalid_course_progress
                )
            end

          _server_at_or_beyond_request ->
            rejection =
              if same_course_step?(pending.progress, server_progress) and
                   not valid_requested_remaining?(course, pending.progress),
                 do: :invalid_course_progress

            complete_pending_action_course(actor_state, pending, now_ms, rejection)
        end
    end
  end

  defp advance_one_progress_segment(actor_state, pending, server_progress) do
    course = actor_state.active_course
    values = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
    requested = pending.progress

    same_step? =
      requested.cycle == server_progress.cycle and
        requested.step_index == server_progress.step_index

    delta_ms =
      if same_step?,
        do: server_progress.remaining_ms - requested.remaining_ms,
        else: server_progress.remaining_ms

    if delta_ms < 0 do
      {:error, :invalid_course_progress}
    else
      sample = advance_action_course_safely(course, values, course.progress.sampled_at + delta_ms)

      if Map.get(sample, :invalid_reason) do
        {:error, :invalid_course_progress}
      else
        current_step = ActionCourse.progress(sample.course)

        if ((same_step? and current_step) &&
              current_step.cycle == requested.cycle) and
             current_step.step_index == requested.step_index and
             current_step.remaining_ms != requested.remaining_ms do
          {:error, :invalid_course_progress}
        else
          {:ok, put_course_sample(actor_state, sample, course.progress.sampled_at + delta_ms)}
        end
      end
    end
  end

  defp queued_furthest_transition(actor_state, pending, preceding, next_definition) do
    requested_progress = param(preceding, :progress)

    pending_course =
      ActionCourse.validate_course!(
        pending.definition,
        actor_course_attributes(actor_state),
        actor_state.vectors
      )

    if ActionCourse.valid_progress?(pending_course, requested_progress) do
      {:ok,
       %{
         preceding_course_id: pending_course.id,
         progress: normalize_requested_progress!(requested_progress),
         definition: next_definition
       }}
    else
      {:error, :invalid_course_progress}
    end
  rescue
    error in [ArgumentError, ArithmeticError, KeyError, FunctionClauseError] ->
      {:error, error}
  end

  defp actor_course_attributes(actor_state) do
    Map.new(actor_state.attributes, fn {name, state} ->
      {name,
       %{
         value: state.value,
         change_rate_base: state.change_rate_base,
         boundaries: state.boundaries
       }}
    end)
  end

  defp complete_pending_action_course(actor_state, pending, now_ms, rejection \\ nil) do
    actor_state = %{actor_state | pending_action_course: nil}
    attributes = actor_state.attributes
    origin = Map.new(attributes, fn {name, state} -> {name, state.value} end)

    course_attributes =
      Map.new(attributes, fn {name, state} ->
        {name, %{state | value: Map.fetch!(origin, name)}}
      end)

    case ActionCourse.start_course(
           pending.definition,
           course_attributes,
           now_ms,
           actor_state.vectors
         ) do
      {:ok, course} ->
        sample = advance_action_course_safely(course, origin, now_ms)

        actor_state =
          actor_state
          |> put_course_sample(sample, now_ms)
          |> Map.put(:active_course_completed?, sample.completed?)

        case :queue.out(Map.get(pending, :queue, :queue.new())) do
          {{:value, next}, rest} ->
            next_pending = %{
              preceding_course_id: course.id,
              progress: next.progress,
              definition: next.definition,
              queue: rest,
              created_at: now_ms,
              rejected: rejection || Map.get(pending, :rejected)
            }

            {Map.put(actor_state, :pending_action_course, next_pending), sample.values}

          {:empty, _queue} ->
            decision = %{course_id: course.id, winner: :server}
            rejected = rejection || Map.get(pending, :rejected)
            decision = if rejected, do: Map.put(decision, :rejected, rejected), else: decision
            {Map.put(actor_state, :furthest_progress_decision, decision), sample.values}
        end

      {:error, _reason} ->
        {actor_state, origin}
    end
  end

  defp advance_course_cursor(actor_state, course, now_ms) do
    current_values =
      Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)

    sample = advance_action_course_safely(course, current_values, now_ms)
    invalid? = not is_nil(Map.get(sample, :invalid_reason))

    %{
      actor_state
      | active_course: if(invalid?, do: nil, else: sample.course),
        active_course_completed?: sample.completed? or invalid?
    }
  end

  defp client_responsive?(reconciliation),
    do: reconciliation_policy(reconciliation) in [:client_responsive, :furthest_progress]

  defp client_authoritative?(reconciliation),
    do: reconciliation_policy(reconciliation) == :client_authoritative

  defp furthest_progress?(reconciliation),
    do: reconciliation_policy(reconciliation) == :furthest_progress

  defp put_furthest_progress_decision(socket, actor_name, course_id, winner) do
    actor_state = get_in(runtime(socket), [@actors_key, actor_name])

    update_actor_state(socket, actor_name, %{
      actor_state
      | furthest_progress_decision: %{course_id: course_id, winner: winner}
    })
  end

  defp reconciliation_policy(reconciliation) when is_map(reconciliation) do
    Map.get(reconciliation, :policy, Map.get(reconciliation, "policy"))
  end

  defp reconciliation_policy(policy), do: policy

  defp advance_course_attributes(actor_state, course, now_ms) do
    current_values =
      Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)

    sample = advance_action_course_safely(course, current_values, now_ms)

    attributes =
      Map.new(actor_state.attributes, fn {name, state} ->
        value = Map.fetch!(sample.values, name)
        rate = Map.fetch!(sample.change_rates, name)
        {value, rate} = clamp_and_constrain(value, rate, state.boundaries)
        {name, %{state | value: value, change_rate: rate, sampled_at: now_ms}}
      end)

    invalid? = not is_nil(Map.get(sample, :invalid_reason))

    {%{
       actor_state
       | attributes: attributes,
         active_course: if(invalid?, do: nil, else: sample.course),
         active_course_completed?: sample.completed? or invalid?
     }, sample.values}
  end

  defp advance_action_course_safely(course, values, now_ms) do
    case ActionCourse.advance_course(course, values, now_ms) do
      %{values: _values, change_rates: _change_rates, completed?: _completed?} = sample ->
        if valid_course_sample?(sample, values) do
          if is_nil(Map.get(sample, :invalid_reason)) and not is_map(Map.get(sample, :course)) do
            invalidated_course_sample(
              course,
              values,
              now_ms,
              "action course sample omitted its cursor"
            )
          else
            Map.put_new(sample, :course, course)
          end
        else
          invalidated_course_sample(
            course,
            values,
            now_ms,
            "action course sample values were invalid"
          )
        end

      {:error, reason} ->
        invalidated_course_sample(course, values, now_ms, reason)

      other ->
        invalidated_course_sample(
          course,
          values,
          now_ms,
          "invalid action course sample: #{inspect(other)}"
        )
    end
  rescue
    error in [ArgumentError, ArithmeticError, KeyError, FunctionClauseError] ->
      invalidated_course_sample(course, values, now_ms, Exception.message(error))
  end

  defp valid_course_sample?(
         %{values: values, change_rates: change_rates, completed?: completed?},
         expected
       )
       when is_map(values) and is_map(change_rates) and is_boolean(completed?) do
    expected_keys = MapSet.new(Map.keys(expected))

    MapSet.new(Map.keys(values)) == expected_keys and
      MapSet.new(Map.keys(change_rates)) == expected_keys and
      Enum.all?(values, fn {_name, value} -> finite_number?(value) end) and
      Enum.all?(change_rates, fn {_name, rate} -> finite_number?(rate) end)
  end

  defp valid_course_sample?(_sample, _expected), do: false

  defp invalidated_course_sample(course, values, now_ms, reason) do
    course = if is_map(course), do: course, else: %{}
    previous_progress = Map.get(course, :progress, %{})
    previous_progress = if is_map(previous_progress), do: previous_progress, else: %{}
    previous_sampled_at = Map.get(previous_progress, :sampled_at)

    sampled_at =
      if finite_number?(previous_sampled_at),
        do: max(now_ms, previous_sampled_at),
        else: now_ms

    progress =
      Map.merge(previous_progress, %{
        sampled_at: sampled_at,
        completed?: true,
        invalid_reason: reason
      })

    %{
      values: values,
      change_rates: Map.new(values, fn {name, _value} -> {name, 0} end),
      completed?: true,
      course: Map.put(course, :progress, progress),
      invalid_reason: reason
    }
  end

  defp advance_continuous_attributes(actor_state, now_ms) do
    current_values = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
    boundaries = Map.new(actor_state.attributes, fn {name, state} -> {name, state.boundaries} end)

    target_sample =
      if is_number(actor_state.target_sampled_at) do
        advance_values(
          actor_state.targets,
          actor_state.target_change_rates,
          boundaries,
          max(now_ms - actor_state.target_sampled_at, 0)
        )
      else
        %{values: %{}, change_rates: %{}}
      end

    pursuit_rates = pursuit_rates(actor_state, current_values, target_sample.values)

    Enum.reduce(actor_state.attributes, {%{}, %{}}, fn {name, state}, {attributes, values} ->
      elapsed_ms = max(now_ms - state.sampled_at, 0)

      {value, rate} =
        case {Map.fetch(pursuit_rates, name), Map.fetch(target_sample.values, name)} do
          {{:ok, rate}, {:ok, target}} ->
            pursue_scalar(state.value, target, rate, state.boundaries, elapsed_ms)

          _without_target ->
            result = advance_scalar(state.value, state.change_rate, state.boundaries, elapsed_ms)
            {result.value, result.change_rate}
        end

      next_state = %{state | value: value, change_rate: rate, sampled_at: now_ms}
      {Map.put(attributes, name, next_state), Map.put(values, name, value)}
    end)
    |> then(fn {attributes, values} ->
      actor_state = %{
        actor_state
        | attributes: attributes,
          targets: target_sample.values,
          target_change_rates: target_sample.change_rates,
          target_sampled_at: if(is_number(actor_state.target_sampled_at), do: now_ms)
      }

      {actor_state, values}
    end)
  end

  defp pursuit_rates(actor_state, current_values, target_values) do
    rates_by_attribute =
      Enum.reduce(actor_state.vectors, %{}, fn {_vector_name, members}, rates ->
        members = Enum.filter(members, &Map.has_key?(target_values, &1))

        magnitude =
          members
          |> Enum.map(fn name ->
            Map.fetch!(target_values, name) - Map.fetch!(current_values, name)
          end)
          |> Enum.map(&(&1 * &1))
          |> Enum.sum()
          |> :math.sqrt()

        if magnitude <= 0.000001 do
          Enum.reduce(members, rates, &Map.put(&2, &1, 0))
        else
          Enum.reduce(members, rates, fn name, rates ->
            delta = Map.fetch!(target_values, name) - Map.fetch!(current_values, name)
            base = Map.fetch!(actor_state.attributes, name).change_rate_base
            rate = delta / magnitude * base

            if Map.has_key?(rates, name) do
              raise ArgumentError,
                    "actor attribute #{inspect(name)} belongs to multiple pursuing vectors"
            end

            Map.put(rates, name, rate)
          end)
        end
      end)

    rates_by_attribute
  end

  defp pursue_scalar(value, target, rate, boundaries, elapsed_ms) do
    step = rate * elapsed_ms / 1000

    value =
      cond do
        abs(target - value) <= 0.000001 -> target
        target > value and step >= target - value -> target
        target < value and step <= target - value -> target
        true -> value + step
      end

    {value, rate} = clamp_and_constrain(value, rate, boundaries)
    if value == target, do: {value, 0}, else: {value, rate}
  end

  defp validate_report(report, attributes, vectors) do
    values = Map.get(report, :values)
    rates = Map.get(report, :change_rates, %{})
    known = Map.keys(attributes) |> MapSet.new()
    required = vectors |> Map.values() |> List.flatten() |> MapSet.new()

    cond do
      not is_map(values) ->
        {:error, :invalid_values}

      not is_map(rates) ->
        {:error, :invalid_change_rates}

      not MapSet.subset?(MapSet.new(Map.keys(values)), known) ->
        {:error, :unknown_attribute}

      not MapSet.subset?(MapSet.new(Map.keys(rates)), known) ->
        {:error, :unknown_attribute}

      not MapSet.subset?(required, MapSet.new(Map.keys(values))) ->
        {:error, :missing_vector_attribute}

      overlap = overlapping_vector_member(vectors) ->
        {:error, {:overlapping_vectors, overlap}}

      not Enum.all?(values, fn {_name, value} -> finite_number?(value) end) ->
        {:error, :invalid_values}

      not Enum.all?(rates, fn {_name, rate} -> finite_number?(rate) end) ->
        {:error, :invalid_change_rates}

      true ->
        {:ok, values, Map.new(values, fn {name, _value} -> {name, Map.get(rates, name, 0)} end)}
    end
  end

  defp overlapping_vector_member(vectors) do
    vectors
    |> Map.values()
    |> List.flatten()
    |> Enum.frequencies()
    |> Enum.find_value(fn {attribute, count} -> if count > 1, do: attribute end)
  end

  defp sample_time(%{sampled_at_ms: value}) when is_number(value) and value >= 0 do
    if finite_number?(value), do: {:ok, value}, else: {:error, :invalid_sample_timestamp}
  end

  defp sample_time(_report), do: {:error, :invalid_sample_timestamp}

  defp fresh_sample(%{seen_client_samples: seen} = state, sampled_at) do
    if sampled_at in seen,
      do: {:error, :stale_sample},
      else: fresh_uncompared_sample(state, sampled_at)
  end

  defp fresh_uncompared_sample(%{last_client_sampled_at: previous}, sampled_at)
       when is_number(previous) and sampled_at <= previous,
       do: {:error, :stale_sample}

  defp fresh_uncompared_sample(_actor_state, _sampled_at), do: :ok

  defp sample_age_ms(report, now_ms) do
    case Map.get(report, :position_server_timestamp_ms) do
      timestamp when is_number(timestamp) ->
        if finite_number?(timestamp),
          do: {:ok, max(now_ms - timestamp, 0)},
          else: {:error, :invalid_position_timing}

      nil ->
        case Map.get(report, :position_age_ms, 0) || 0 do
          age when is_number(age) and age >= 0 and age == age -> {:ok, age}
          _invalid_age -> {:error, :invalid_position_timing}
        end

      _invalid_server_timestamp ->
        {:error, :invalid_position_timing}
    end
  end

  defp finite_number?(number) when is_integer(number), do: true

  defp finite_number?(number) when is_float(number),
    do: number == number and abs(number) <= 1.7976931348623157e308

  defp finite_number?(_number), do: false

  # Checkpoints contain logical state only. Projecting a checkpoint is pure and
  # never changes the live course or invokes application callbacks.
  defp state_time(state) do
    state.attributes |> Map.values() |> Enum.map(& &1.sampled_at) |> Enum.max(fn -> nil end)
  end

  defp remember_state(previous, state) do
    history = if previous, do: Map.get(previous, :temporal_history, []), else: []
    time = state_time(state)

    if is_number(time) do
      checkpoint = Map.drop(state, [:temporal_history, :last_comparison, :seen_client_samples])
      history = [{time, checkpoint} | Enum.reject(history, fn {t, _} -> t == time end)]
      history = history |> Enum.filter(fn {t, _} -> t >= time - 5_000 end) |> Enum.take(256)
      %{state | temporal_history: history}
    else
      state
    end
  end

  defp compare_at(_state, nil, _now, _remote), do: nil
  defp compare_at(_state, time, now, _remote) when time > now, do: nil
  defp compare_at(_state, time, now, _remote) when time < now - 5_000, do: nil

  defp compare_at(state, time, _now, remote) do
    case Enum.find(state.temporal_history, fn {t, _} -> t <= time end) do
      nil ->
        nil

      {_t, checkpoint} ->
        {historical, _} = advance_actor_attributes(checkpoint, time)
        local = Map.new(historical.attributes, fn {name, attr} -> {name, attr.value} end)
        Reconciliation.compare(local, remote, state.vectors)
    end
  end

  defp update_actor_state(socket, actor_name, actor_state) do
    runtime = runtime(socket)
    actor_state = remember_state(get_in(runtime, [@actors_key, actor_name]), actor_state)
    actors = Map.put(Map.get(runtime, @actors_key, %{}), actor_name, actor_state)

    tick_index =
      update_actor_tick_index(
        Map.get(runtime, :actor_tick_index, MapSet.new()),
        actor_name,
        actor_state
      )

    update_runtime(socket, %{@actors_key => actors, actor_tick_index: tick_index})
  end

  defp declared_actor(runtime, actor_name, serial) when is_binary(actor_name) do
    case Map.get(Map.get(runtime, @actors_key, %{}), actor_name) do
      %{serial: ^serial} when is_binary(serial) -> actor_name
      _ -> nil
    end
  end

  defp declared_actor(_runtime, _actor_name, _serial), do: nil

  defp normalize_client_report(params, actor_state) do
    with {:ok, values} <- normalize_named_values(param(params, :values), actor_state.attributes),
         {:ok, rates} <-
           normalize_named_values(param(params, :change_rates, %{}), actor_state.attributes),
         sampled_at when is_number(sampled_at) <- param(params, :sampled_at_ms) do
      report = %{
        sampled_at_ms: sampled_at,
        values: values,
        change_rates: rates
      }

      report =
        Enum.reduce([:position_server_timestamp_ms, :position_age_ms], report, fn key, report ->
          case param(params, key) do
            nil -> report
            value -> Map.put(report, key, value)
          end
        end)

      {:ok, report}
    else
      _invalid_report -> {:error, :invalid_client_sample}
    end
  end

  defp apply_reported_control(params, actor_name, actor_state, socket, now_ms) do
    control_raw = param(params, :control)
    input = param(params, :input)

    case {control_raw, input} do
      {nil, nil} ->
        {:ok, socket, actor_state, false}

      {control_name, input} when is_binary(control_name) and is_map(input) ->
        controls = Map.get(runtime(socket), :controls, %{})

        case find_named_key(controls, control_name) do
          nil ->
            {:error, :unknown_control, socket}

          control_atom ->
            control = Map.fetch!(controls, control_atom)

            kind =
              case param(input, :kind) do
                "vector" -> :vector
                "attribute" -> :attribute
                _ -> nil
              end

            name_raw = param(input, :name)

            binding =
              Enum.find(control.inputs, fn {actor, input_kind, name} ->
                actor == actor_name and input_kind == kind and Atom.to_string(name) == name_raw
              end)

            if is_nil(binding) do
              {:error, :unbound_control_input, socket}
            else
              input_value =
                case kind do
                  :vector ->
                    param(input, :fractions)

                  :attribute ->
                    cond do
                      (Map.has_key?(input, "delta") or Map.has_key?(input, :delta)) and
                          (Map.has_key?(input, "change_rate") or Map.has_key?(input, :change_rate)) ->
                        {:delta, nil}

                      Map.has_key?(input, "delta") or Map.has_key?(input, :delta) ->
                        {:delta, param(input, :delta)}

                      true ->
                        param(input, :change_rate)
                    end

                  _ ->
                    nil
                end

              case do_apply_control_input(
                     socket,
                     control_atom,
                     binding,
                     input_value,
                     now_ms,
                     false
                   ) do
                {:ok, socket} ->
                  {:ok, socket, get_in(runtime(socket), [@actors_key, actor_name]), true}

                {:error, reason, socket} ->
                  {:error, reason, socket}
              end
            end
        end

      _partial_control ->
        {:error, :invalid_control_input, socket}
    end
  end

  defp find_named_key(map, name) do
    Enum.find_value(map, fn {key, _value} ->
      if Atom.to_string(key) == name, do: key
    end)
  end

  defp normalize_named_values(values, attributes) when is_map(values) do
    Enum.reduce_while(values, {:ok, %{}}, fn {raw_name, value}, {:ok, normalized} ->
      case declared_attribute(attributes, raw_name) do
        nil ->
          {:halt, {:error, :unknown_attribute}}

        name ->
          if Map.has_key?(normalized, name),
            do: {:halt, {:error, :duplicate_attribute}},
            else: {:cont, {:ok, Map.put(normalized, name, value)}}
      end
    end)
  end

  defp normalize_named_values(_values, _attributes), do: {:error, :invalid_values}

  defp declared_attribute(attributes, name) when is_atom(name) do
    if Map.has_key?(attributes, name), do: name
  end

  defp declared_attribute(attributes, name) when is_binary(name) do
    Enum.find_value(attributes, fn {attribute, _state} ->
      if Atom.to_string(attribute) == name, do: attribute
    end)
  end

  defp declared_attribute(_attributes, _name), do: nil

  defp param(params, key, default \\ nil) do
    Map.get(params, Atom.to_string(key), Map.get(params, key, default))
  end

  defp project_actor_samples(
         socket,
         assign_name,
         current_assign,
         actors,
         now_ms,
         silent? \\ false
       ) do
    runtime = runtime(socket)

    next_assign =
      Enum.reduce(actors, current_assign, fn {actor_name, actor_state}, assign ->
        assign_key =
          Map.get(Map.get(runtime(socket), :actor_assign_keys, %{}), actor_name, actor_name)

        actor = Map.get(assign, assign_key, %{})
        values = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
        sample = actor_sample(actor_state, now_ms, runtime(socket))

        metadata =
          actor
          |> Map.get(:__lush__, %{})
          |> Map.put(:name, actor_name)
          |> Map.put(:serial, actor_state.serial)
          |> Map.put(:controls, actor_controls(runtime, actor_name))
          |> Map.put(:sample, Map.put(sample, :course, public_course(actor_state)))

        actor = actor |> Map.merge(values) |> Map.put(:__lush__, metadata)
        Map.put(assign, assign_key, actor)
      end)

    if silent?,
      do: put_assign_silently(socket, assign_name, next_assign),
      else: assign(socket, assign_name, next_assign)
  end

  defp publish_actor_snapshots(socket, actor_states, sampled_at, created? \\ false) do
    runtime = runtime(socket)
    assign_name = Map.get(runtime, @assign_key, :lush)
    current_assign = Map.get(socket.assigns, assign_name, %{})
    socket = project_actor_samples(socket, assign_name, current_assign, actor_states, sampled_at)

    socket =
      if Phoenix.LiveView.connected?(socket) do
        # Creation events must be delivered in serial order for the browser watermark.
        states = if created?, do: Enum.sort_by(actor_states, &elem(&1, 0)), else: actor_states

        Enum.reduce(states, socket, fn {actor_name, actor_state}, socket ->
          snapshot = actor_snapshot(actor_name, actor_state, sampled_at, runtime)
          snapshot = if created?, do: Map.put(snapshot, :created, true), else: snapshot
          push_runtime_event(socket, @snapshot_event, snapshot)
        end)
      else
        socket
      end

    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})

    actors =
      Enum.reduce(Map.keys(actor_states), actors, fn actor_name, actors ->
        Map.update(actors, actor_name, nil, &Map.put(&1, :furthest_progress_decision, nil))
      end)

    update_runtime(socket, %{@actors_key => actors})
  end

  defp update_actor_assign(socket, actor_states, sampled_at) do
    runtime = runtime(socket)
    assign_name = Map.get(runtime, @assign_key, :lush)
    current_assign = Map.get(socket.assigns, assign_name, %{})
    project_actor_samples(socket, assign_name, current_assign, actor_states, sampled_at)
  end

  defp actor_sample(actor_state, sampled_at, runtime) do
    %{
      serial: actor_state.serial,
      values: Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end),
      change_rates:
        Map.new(actor_state.attributes, fn {name, state} -> {name, state.change_rate} end),
      uncontrolled_change_rates:
        Map.new(actor_state.attributes, fn {name, state} ->
          {name, state.uncontrolled_change_rate}
        end),
      control_inputs: control_input_snapshot(runtime, actor_state),
      sampled_at_ms: sampled_at,
      course: public_course(actor_state)
    }
  end

  defp actor_snapshot(actor_name, actor_state, sampled_at, runtime) do
    controls = actor_controls(runtime, actor_name)

    %{
      actor: actor_name,
      serial: actor_state.serial,
      actor_tick_interval_ms:
        Map.get(runtime, :actor_tick_interval_ms, @default_tick_interval_ms),
      sampled_at_ms: sampled_at,
      values: string_keyed(actor_state.attributes, & &1.value),
      change_rates: string_keyed(actor_state.attributes, & &1.change_rate),
      uncontrolled_change_rates:
        string_keyed(actor_state.attributes, & &1.uncontrolled_change_rate),
      change_rate_bases: string_keyed(actor_state.attributes, & &1.change_rate_base),
      boundaries:
        actor_state.attributes
        |> Enum.reject(fn {_name, state} -> is_nil(state.boundaries) end)
        |> Map.new(fn {name, state} ->
          {Atom.to_string(name), Tuple.to_list(state.boundaries)}
        end),
      boundary_policies:
        actor_state.attributes
        |> Enum.filter(fn {_name, state} -> Map.get(state, :on_boundary) == :stop_action end)
        |> Map.new(fn {name, state} -> {Atom.to_string(name), state.on_boundary} end),
      vectors:
        Map.new(actor_state.vectors, fn {name, members} ->
          {Atom.to_string(name), Enum.map(members, &Atom.to_string/1)}
        end),
      reconciliation: actor_state.reconciliation,
      controls: serializable_controls(controls, runtime),
      control_inputs: control_input_snapshot(runtime, actor_state),
      course: public_course(actor_state)
    }
    |> then(fn snapshot ->
      if actor_state.correction,
        do: Map.put(snapshot, :correction, actor_state.correction),
        else: snapshot
    end)
    |> then(fn snapshot ->
      if actor_state.extrapolation,
        do: Map.put(snapshot, :extrapolation, actor_state.extrapolation),
        else: snapshot
    end)
    |> maybe_put_furthest_progress_winner(actor_name, actor_state, runtime)
  end

  defp maybe_put_furthest_progress_winner(snapshot, actor_name, actor_state, runtime) do
    decision =
      Map.get(actor_state, :furthest_progress_decision) ||
        get_in(runtime, [:furthest_progress_decisions, actor_name])

    if is_map(decision) and is_map(actor_state.active_course) and
         decision.course_id == actor_state.active_course.id do
      snapshot = Map.put(snapshot, :furthest_progress_winner, Atom.to_string(decision.winner))

      if decision[:rejected],
        do: Map.put(snapshot, :furthest_progress_rejected, Atom.to_string(decision.rejected)),
        else: snapshot
    else
      snapshot
    end
  end

  defp build_actor_control_index(controls) do
    Enum.reduce(controls, %{}, fn {name, control}, index ->
      Enum.reduce(control_actor_names(control), index, fn actor, index ->
        Map.update(index, actor, MapSet.new([name]), &MapSet.put(&1, name))
      end)
    end)
  end

  defp actor_controls(runtime, actor_name) do
    names = Map.get(Map.get(runtime, :actor_control_index, %{}), actor_name, MapSet.new())
    controls = Map.get(runtime, :controls, %{})
    Map.new(names, fn name -> {name, Map.fetch!(controls, name)} end)
  end

  defp indexed_actor_contributions(runtime, actor_name) do
    keys = Map.get(Map.get(runtime, :actor_contribution_index, %{}), actor_name, MapSet.new())
    contributions = Map.get(runtime, :control_contributions, %{})
    Enum.map(keys, fn key -> {key, Map.fetch!(contributions, key)} end)
  end

  defp control_actor_names(control) do
    input_actors = Enum.map(Map.get(control, :inputs, []), &elem(&1, 0))
    course_actors = Enum.map(Map.get(control, :courses, []), &elem(&1, 0))
    input_actors ++ course_actors
  end

  defp serializable_controls(controls, runtime) do
    Map.new(controls, fn {control_name, control} ->
      inputs =
        Enum.map(control.inputs, fn {actor, kind, name} ->
          %{
            actor: to_string(actor),
            serial: actor_serial(runtime, actor),
            kind: Atom.to_string(kind),
            name: Atom.to_string(name)
          }
        end)

      serialized = %{
        type: Atom.to_string(control.type),
        enabled: control.enabled,
        resume_held_keys: control.resume_held_keys,
        inputs: inputs
      }

      serialized =
        case control.type do
          :keyboard ->
            Map.put(serialized, :button_set, serializable_button_set(control.button_set))

          :trigger ->
            serialized
            |> Map.put(:input_index, control.input_index)
            |> Map.put(:course_id_prefix, control.course_id_prefix)
            |> Map.put(:courses, serializable_trigger_courses(control.courses, runtime))

          :mousemove ->
            serialized
            |> Map.put(:input_index, control.input_index)
            |> Map.put(:course_id_prefix, control.course_id_prefix)
            |> Map.put(:mode, Atom.to_string(control.mode))

          _type ->
            serialized
        end

      serialized =
        if Map.get(control, :revision, 0) > 0,
          do: Map.put(serialized, :revision, control.revision),
          else: serialized

      {Atom.to_string(control_name), serialized}
    end)
  end

  defp serializable_button_set(scheme) when scheme in [:arrows, :wasd],
    do: Atom.to_string(scheme)

  defp serializable_button_set(nil), do: nil

  defp serializable_button_set(bindings) do
    Enum.map(bindings, fn
      {key, amount} ->
        %{key: serializable_button_key(key), amount: amount}

      {key, dimension, amount} ->
        %{
          key: serializable_button_key(key),
          dimension: Atom.to_string(dimension),
          amount: amount
        }
    end)
  end

  defp serializable_button_key({:mouse_button, button}),
    do: %{mouse_button: Atom.to_string(button)}

  defp serializable_button_key(key), do: key

  defp serializable_trigger_courses(courses, runtime) do
    Enum.map(courses, fn {actor, definition} ->
      definition =
        definition
        |> Map.merge(%{origin: %{}, started_at: 0})
        |> ActionCourse.course_to_json_map()
        |> Map.drop(["origin", "started_at"])

      %{actor: to_string(actor), serial: actor_serial(runtime, actor), definition: definition}
    end)
  end

  defp actor_serial(runtime, actor) do
    get_in(runtime, [@actors_key, actor, :serial])
  end

  defp valid_control_actor?(params, runtime, actor) do
    serial = param(params, :serial)
    is_binary(serial) and actor_serial(runtime, actor) == serial
  end

  defp control_input_snapshot(runtime, actor_state) do
    runtime
    |> indexed_actor_contributions(actor_state.name)
    |> Enum.group_by(fn {{control, _actor, _kind, _name}, _input} -> control end)
    |> Map.new(fn {control, entries} ->
      inputs =
        Enum.map(entries, fn {{_control, _actor, _kind, _name}, input} ->
          base = %{kind: Atom.to_string(input.kind), name: Atom.to_string(input.name)}

          case input.kind do
            :vector ->
              Map.put(
                base,
                :fractions,
                Map.new(input.fractions, fn {name, fraction} ->
                  {Atom.to_string(name), fraction}
                end)
              )

            :attribute ->
              Map.put(base, :change_rate, input.change_rate)
          end
        end)

      {Atom.to_string(control), inputs}
    end)
  end

  defp string_keyed(attributes, value_fun) do
    Map.new(attributes, fn {name, state} -> {Atom.to_string(name), value_fun.(state)} end)
  end

  defp schedule_actor_tick(socket) do
    runtime = runtime(socket)

    if Map.get(runtime, :actor_hooks_attached?, false) and
         not Map.get(runtime, :actor_tick_scheduled?, false) and actor_tick_active?(runtime) do
      interval = Map.get(runtime, :actor_tick_interval_ms, @default_tick_interval_ms)
      timer = Process.send_after(self(), @tick_message, interval)
      update_runtime(socket, %{actor_tick_scheduled?: true, actor_tick_timer: timer})
    else
      socket
    end
  end

  defp build_actor_tick_index(actors) do
    Enum.reduce(actors, MapSet.new(), fn {name, state}, index ->
      update_actor_tick_index(index, name, state)
    end)
  end

  defp update_actor_tick_index(index, name, state) do
    if timer_actor_active?(state), do: MapSet.put(index, name), else: MapSet.delete(index, name)
  end

  defp actor_tick_active?(runtime),
    do: MapSet.size(Map.get(runtime, :actor_tick_index, MapSet.new())) > 0

  defp timer_actor_active?(actor_state) do
    if Map.get(actor_state, :pending_action_course) do
      true
    else
      timer_actor_active_without_pending?(actor_state)
    end
  end

  defp timer_actor_active_without_pending?(actor_state) do
    case Map.get(actor_state, :active_course) do
      nil ->
        actor_motion_active?(actor_state)

      _course ->
        if reconciliation_policy(Map.get(actor_state, :reconciliation)) in [
             :client_responsive,
             :client_authoritative,
             :furthest_progress
           ] and Map.get(actor_state, :active_course_completed?, false) do
          actor_motion_active?(actor_state)
        else
          not Map.get(actor_state, :active_course_completed?, false)
        end
    end
  end

  defp actor_motion_active?(actor_state) do
    pursuit_active? =
      Enum.any?(actor_state.targets, fn {name, target} ->
        state = Map.fetch!(actor_state.attributes, name)
        target_rate = Map.get(actor_state.target_change_rates, name, 0)
        target != state.value or target_rate != 0
      end)

    direct_motion_active? =
      Enum.any?(actor_state.attributes, fn {_name, state} -> state.change_rate != 0 end)

    pursuit_active? or direct_motion_active?
  end

  defp handle_tick(socket) do
    socket = update_runtime(socket, %{actor_tick_scheduled?: false, actor_tick_timer: nil})
    socket = advance_timer_actors(socket, System.monotonic_time(:millisecond))
    schedule_actor_tick(socket)
  end

  defp advance_timer_actors(socket, now_ms) do
    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})

    advanced_actors =
      runtime
      |> Map.get(:actor_tick_index, MapSet.new())
      |> Map.new(fn actor_name ->
        actor_state = Map.fetch!(actors, actor_name)
        {advanced, _values} = advance_actor_attributes(actor_state, now_ms)
        {actor_name, remember_state(actor_state, advanced)}
      end)

    if map_size(advanced_actors) == 0 do
      socket
    else
      tick_index =
        Enum.reduce(advanced_actors, Map.get(runtime, :actor_tick_index, MapSet.new()), fn {name,
                                                                                            state},
                                                                                           index ->
          update_actor_tick_index(index, name, state)
        end)

      socket =
        update_runtime(socket, %{
          @actors_key => Map.merge(actors, advanced_actors),
          actor_tick_index: tick_index
        })

      changed_actors =
        Map.filter(advanced_actors, fn {actor_name, actor_state} ->
          is_nil(Map.get(actor_state, :pending_action_course)) and
            actor_render_state_changed?(Map.fetch!(actors, actor_name), actor_state)
        end)

      {client_authoritative, publishable} =
        Enum.split_with(changed_actors, fn {_actor_name, actor_state} ->
          client_authoritative?(actor_state.reconciliation)
        end)

      socket = update_actor_assign(socket, Map.new(client_authoritative), now_ms)

      if publishable == [],
        do: socket,
        else: publish_actor_snapshots(socket, Map.new(publishable), now_ms)
    end
  end

  defp actor_render_state_changed?(before, next_state) do
    render_values(before) != render_values(next_state) or
      course_identity(before) != course_identity(next_state)
  end

  defp course_identity(%{active_course: %{id: id, started_at: started_at}}),
    do: {id, started_at}

  defp course_identity(_actor_state), do: nil

  defp render_values(actor_state) do
    Map.new(actor_state.attributes, fn {name, state} ->
      {name, {state.value, state.change_rate}}
    end)
  end

  defp normalize_tick_interval!(value) when is_integer(value) and value > 0, do: value

  defp normalize_tick_interval!(value) when is_float(value) and value > 0 do
    if finite_number?(value), do: max(ceil(value), 1), else: invalid_tick_interval!()
  end

  defp normalize_tick_interval!(_value), do: invalid_tick_interval!()

  defp invalid_tick_interval!,
    do: raise(ArgumentError, "actor tick_interval_ms must be a finite positive number")

  defp public_course(%{
         active_course:
           %{
             id: _id,
             started_at: _started_at,
             origin: _origin,
             steps: _steps,
             repeat: _repeat
           } = course
       }),
       do: ActionCourse.course_to_json_map(course)

  defp public_course(_actor_state), do: nil

  defp advance_scalar(value, rate, boundaries, elapsed_ms) do
    projected = value + rate * elapsed_ms / 1000
    {value, rate} = clamp_and_constrain(projected, rate, boundaries)
    %{value: value, change_rate: rate}
  end

  defp clamp_and_constrain(value, rate, {minimum, maximum}) do
    value = min(max(value, minimum), maximum)

    rate =
      cond do
        value <= minimum and rate < 0 -> 0
        value >= maximum and rate > 0 -> 0
        true -> rate
      end

    {value, rate}
  end

  defp clamp_and_constrain(value, rate, [minimum, maximum]),
    do: clamp_and_constrain(value, rate, {minimum, maximum})

  defp clamp_and_constrain(value, rate, _unbounded), do: {value, rate}

  defp runtime(socket), do: Map.get(socket.private, @runtime_key, %{})

  defp update_runtime(socket, values) do
    runtime = Map.merge(runtime(socket), values)
    %{socket | private: Map.put(socket.private, @runtime_key, runtime)}
  end
end
