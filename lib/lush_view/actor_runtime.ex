defmodule LushView.ActorRuntime do
  @moduledoc """
  Initializes and advances actor attributes independently of their renderer.

  Actor state is kept under `socket.private[:lush_view][:actors]` and scalar
  values are projected into the configured actor assign for LiveView tracking.
  """

  import Phoenix.Component, only: [assign: 3]
  import Phoenix.LiveView, only: [attach_hook: 4, push_event: 3]

  @runtime_key :lush_view
  @actors_key :actors
  @assign_key :actor_assign_name
  @sample_event "lush:actor_sample"
  @snapshot_event "lush:actor_snapshot"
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

  def handle_event(_event, _params, socket), do: {:cont, socket}

  @doc false
  def handle_event_at(@sample_event, params, socket, now_ms) when is_map(params) do
    runtime = runtime(socket)
    actor_string = Map.get(params, "actor") || Map.get(params, :actor)

    case declared_actor(runtime, actor_string) do
      nil ->
        {:halt, %{accepted: false}, socket}

      actor_name ->
        actor_state = get_in(runtime, [@actors_key, actor_name])

        with {:ok, report} <- normalize_client_report(params, actor_state),
             {:ok, socket} <- reconcile(socket, actor_name, report, now_ms) do
          {:halt, %{accepted: true, actor: actor_string}, socket}
        else
          _invalid_report ->
            {:halt, %{accepted: false}, socket}
        end
    end
  end

  def handle_event_at(@sample_event, _params, socket, _now_ms),
    do: {:halt, %{accepted: false}, socket}

  def handle_event_at(_event, _params, socket, _now_ms), do: {:cont, socket}

  @doc false
  def initialize(
        socket,
        %{actors: actors},
        assign_name,
        sampled_at \\ System.monotonic_time(:millisecond)
      )
      when is_atom(assign_name) and not is_nil(assign_name) and is_number(sampled_at) do
    actor_states =
      Map.new(actors, fn {actor_name, actor_config} ->
        attributes =
          Map.new(actor_config.attributes, fn {attribute, definition} ->
            {attribute,
             %{
               value: Map.fetch!(definition, :value),
               change_rate: Map.get(definition, :change_rate, 0),
               change_rate_base: Map.get(definition, :change_rate_base),
               boundaries: Map.get(definition, :boundaries),
               sampled_at: sampled_at
             }}
          end)

        {actor_name,
         %{
           attributes: attributes,
           vectors: actor_config.vectors,
           targets: %{},
           target_change_rates: %{},
           target_sampled_at: nil,
           last_client_sampled_at: nil,
           reconciliation: Map.get(actor_config, :reconciliation)
         }}
      end)

    socket = update_runtime(socket, %{@actors_key => actor_states, @assign_key => assign_name})
    publish_actor_snapshots(socket, actor_states, sampled_at)
  end

  @doc "Advances every actor attribute to `now_ms` and projects its scalar value."
  def advance(socket, now_ms \\ System.monotonic_time(:millisecond)) when is_number(now_ms),
    do: advance(socket, now_ms, true)

  defp advance(socket, now_ms, publish?) do
    runtime = runtime(socket)
    actors = Map.get(runtime, @actors_key, %{})

    actors =
      Enum.reduce(actors, %{}, fn {actor_name, actor_state}, actors ->
        {actor_state, _values} = advance_actor_attributes(actor_state, now_ms)
        Map.put(actors, actor_name, actor_state)
      end)

    socket = update_runtime(socket, %{@actors_key => actors})
    if publish?, do: publish_actor_snapshots(socket, actors, now_ms), else: update_actor_assign(socket, actors, now_ms)
  end

  @doc "Accepts a newer named client sample and stores projected vector targets for pursuit."
  def reconcile(socket, actor_name, report, now_ms \\ System.monotonic_time(:millisecond))

  def reconcile(socket, actor_name, report, now_ms)
      when is_atom(actor_name) and is_map(report) and is_number(now_ms) do
    runtime = runtime(socket)
    actor_state = get_in(runtime, [@actors_key, actor_name])

    with %{attributes: attributes, vectors: vectors} = actor_state when is_map(actor_state) <- actor_state,
         {:ok, sampled_at} <- sample_time(report),
         :ok <- fresh_sample(actor_state, sampled_at),
         {:ok, values, change_rates} <- validate_report(report, attributes, vectors),
         {:ok, age_ms} <- sample_age_ms(report, now_ms) do
      bounds = Map.new(attributes, fn {name, state} -> {name, state.boundaries} end)
      projected = advance_values(values, change_rates, bounds, age_ms)

      socket = advance(socket, now_ms, false)
      runtime = runtime(socket)
      actor_state = get_in(runtime, [@actors_key, actor_name])

      actor_state = %{
        actor_state
        | targets: projected.values,
          target_change_rates: projected.change_rates,
          target_sampled_at: now_ms,
          last_client_sampled_at: sampled_at
      }

      socket = update_actor_state(socket, actor_name, actor_state)
      socket = publish_actor_snapshots(socket, %{actor_name => actor_state}, now_ms)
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
          |> Enum.map(fn name -> Map.fetch!(target_values, name) - Map.fetch!(current_values, name) end)
          |> Enum.map(&(&1 * &1))
          |> Enum.sum()
          |> :math.sqrt()

        if magnitude <= 0.000001 do
          rates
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
      not is_map(values) -> {:error, :invalid_values}
      not is_map(rates) -> {:error, :invalid_change_rates}
      not MapSet.subset?(MapSet.new(Map.keys(values)), known) -> {:error, :unknown_attribute}
      not MapSet.subset?(MapSet.new(Map.keys(rates)), known) -> {:error, :unknown_attribute}
      not MapSet.subset?(required, MapSet.new(Map.keys(values))) -> {:error, :missing_vector_attribute}
      overlap = overlapping_vector_member(vectors) -> {:error, {:overlapping_vectors, overlap}}
      not Enum.all?(values, fn {_name, value} -> finite_number?(value) end) -> {:error, :invalid_values}
      not Enum.all?(rates, fn {_name, rate} -> finite_number?(rate) end) -> {:error, :invalid_change_rates}
      true -> {:ok, values, Map.new(values, fn {name, _value} -> {name, Map.get(rates, name, 0)} end)}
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

  defp fresh_sample(%{last_client_sampled_at: previous}, sampled_at)
       when is_number(previous) and sampled_at <= previous,
       do: {:error, :stale_sample}

  defp fresh_sample(_actor_state, _sampled_at), do: :ok

  defp sample_age_ms(report, now_ms) do
    case Map.get(report, :position_server_timestamp_ms) do
      timestamp when is_number(timestamp) ->
        if finite_number?(timestamp), do: {:ok, max(now_ms - timestamp, 0)}, else: {:error, :invalid_position_timing}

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

  defp update_actor_state(socket, actor_name, actor_state) do
    runtime = runtime(socket)
    actors = Map.put(Map.get(runtime, @actors_key, %{}), actor_name, actor_state)
    update_runtime(socket, %{@actors_key => actors})
  end

  defp declared_actor(runtime, actor_name) when is_binary(actor_name) do
    runtime
    |> Map.get(@actors_key, %{})
    |> Enum.find_value(fn {name, _state} -> if Atom.to_string(name) == actor_name, do: name end)
  end

  defp declared_actor(_runtime, _actor_name), do: nil

  defp normalize_client_report(params, actor_state) do
    with {:ok, values} <- normalize_named_values(param(params, :values), actor_state.attributes),
         {:ok, rates} <- normalize_named_values(param(params, :change_rates, %{}), actor_state.attributes),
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

  defp normalize_named_values(values, attributes) when is_map(values) do
    Enum.reduce_while(values, {:ok, %{}}, fn {raw_name, value}, {:ok, normalized} ->
      case declared_attribute(attributes, raw_name) do
        nil -> {:halt, {:error, :unknown_attribute}}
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

  defp project_actor_samples(socket, assign_name, current_assign, actors, now_ms) do
    next_assign =
      Enum.reduce(actors, current_assign, fn {actor_name, actor_state}, assign ->
        actor = Map.get(assign, actor_name, %{})
        values = Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end)
        sample = actor_sample(actor_state, now_ms)
        metadata = Map.get(actor, :__lush__, %{}) |> Map.put(:sample, sample)
        actor = actor |> Map.merge(values) |> Map.put(:__lush__, metadata)
        Map.put(assign, actor_name, actor)
      end)

    assign(socket, assign_name, next_assign)
  end

  defp publish_actor_snapshots(socket, actor_states, sampled_at) do
    runtime = runtime(socket)
    assign_name = Map.get(runtime, @assign_key, :lush)
    current_assign = Map.get(socket.assigns, assign_name, %{})
    socket = project_actor_samples(socket, assign_name, current_assign, actor_states, sampled_at)

    if Phoenix.LiveView.connected?(socket) do
      Enum.reduce(actor_states, socket, fn {actor_name, actor_state}, socket ->
        push_event(socket, @snapshot_event, actor_snapshot(actor_name, actor_state, sampled_at))
      end)
    else
      socket
    end
  end

  defp update_actor_assign(socket, actor_states, sampled_at) do
    runtime = runtime(socket)
    assign_name = Map.get(runtime, @assign_key, :lush)
    current_assign = Map.get(socket.assigns, assign_name, %{})
    project_actor_samples(socket, assign_name, current_assign, actor_states, sampled_at)
  end

  defp actor_sample(actor_state, sampled_at) do
    %{
      values: Map.new(actor_state.attributes, fn {name, state} -> {name, state.value} end),
      change_rates: Map.new(actor_state.attributes, fn {name, state} -> {name, state.change_rate} end),
      sampled_at_ms: sampled_at
    }
  end

  defp actor_snapshot(actor_name, actor_state, sampled_at) do
    %{
      actor: Atom.to_string(actor_name),
      sampled_at_ms: sampled_at,
      values: string_keyed(actor_state.attributes, & &1.value),
      change_rates: string_keyed(actor_state.attributes, & &1.change_rate),
      change_rate_bases: string_keyed(actor_state.attributes, & &1.change_rate_base),
      boundaries:
        actor_state.attributes
        |> Enum.reject(fn {_name, state} -> is_nil(state.boundaries) end)
        |> Map.new(fn {name, state} -> {Atom.to_string(name), Tuple.to_list(state.boundaries)} end),
      vectors: Map.new(actor_state.vectors, fn {name, members} ->
        {Atom.to_string(name), Enum.map(members, &Atom.to_string/1)}
      end),
      reconciliation: actor_state.reconciliation
    }
  end

  defp string_keyed(attributes, value_fun) do
    Map.new(attributes, fn {name, state} -> {Atom.to_string(name), value_fun.(state)} end)
  end

  defp schedule_actor_tick(socket) do
    runtime = runtime(socket)

    if Map.get(runtime, :actor_hooks_attached?, false) and
         not Map.get(runtime, :actor_tick_scheduled?, false) and actor_pursuit_active?(runtime) do
      interval = Map.get(runtime, :actor_tick_interval_ms, @default_tick_interval_ms)
      timer = Process.send_after(self(), @tick_message, interval)
      update_runtime(socket, %{actor_tick_scheduled?: true, actor_tick_timer: timer})
    else
      socket
    end
  end

  defp actor_pursuit_active?(runtime) do
    runtime
    |> Map.get(@actors_key, %{})
    |> Enum.any?(fn {_actor_name, actor_state} ->
      Enum.any?(actor_state.targets, fn {name, target} ->
        state = Map.fetch!(actor_state.attributes, name)
        target_rate = Map.get(actor_state.target_change_rates, name, 0)
        abs(target - state.value) > 0.000001 or target_rate != 0
      end)
    end)
  end

  defp handle_tick(socket) do
    socket = update_runtime(socket, %{actor_tick_scheduled?: false, actor_tick_timer: nil})
    socket = advance(socket, System.monotonic_time(:millisecond))
    schedule_actor_tick(socket)
  end

  defp normalize_tick_interval!(value) when is_integer(value) and value > 0, do: value

  defp normalize_tick_interval!(value) when is_float(value) and value > 0 do
    if finite_number?(value), do: max(ceil(value), 1), else: invalid_tick_interval!()
  end

  defp normalize_tick_interval!(_value), do: invalid_tick_interval!()

  defp invalid_tick_interval!,
    do: raise(ArgumentError, "actor tick_interval_ms must be a finite positive number")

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
