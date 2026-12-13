defmodule LushView.ActionCourse do
  @moduledoc """
  Describes and samples ordered action courses over named numeric attributes.

  Courses contain sequential steps. A step is one action or a group of
  concurrent actions. Each action supplies two factor entries from distinct
  categories among rate, amount, and time; the remaining category is derived.
  """

  @factor_categories %{
    add: :amount,
    target: :amount,
    rate: :rate,
    base_rate: :rate,
    milliseconds: :time
  }

  @doc "Builds one declarative action from an attribute and two factor keywords."
  def action(attribute, factors, options \\ [])

  def action(attribute, factors, options)
      when is_atom(attribute) and is_list(factors) and is_list(options) do
    unless Keyword.keyword?(factors),
      do: raise(ArgumentError, "action factors must be a keyword list")

    unless Keyword.keyword?(options),
      do: raise(ArgumentError, "action options must be a keyword list")

    validate_factors!(factors)
    reject_duplicate_keys!(options, "action options")
    validate_action_options!(options)

    %{
      __lush_action__: true,
      attribute: attribute,
      factors: factors,
      options: options
    }
  end

  def action(_attribute, _factors, _options),
    do: raise(ArgumentError, "action expects an atom attribute and two factor keywords")

  @doc "Builds a concurrent step from a nonempty list of actions."
  def step(actions, options \\ [])

  def step(actions, options) when is_list(actions) and actions != [] and is_list(options) do
    unless Enum.all?(actions, &action_descriptor?/1),
      do: raise(ArgumentError, "step expects a nonempty list of action descriptors")

    unless Keyword.keyword?(options),
      do: raise(ArgumentError, "step options must be a keyword list")

    reject_duplicate_keys!(options, "step options")
    reject_unknown_options!(options, [:completion], "step options")
    completion = Keyword.get(options, :completion, :all)

    unless completion in [:all, :any],
      do: raise(ArgumentError, "step completion must be :all or :any")

    %{__lush_step__: true, actions: actions, completion: completion}
  end

  def step(_actions, _options),
    do: raise(ArgumentError, "step expects a nonempty list of action descriptors")

  @doc false
  def validate_course!(definition, attributes) when is_map(definition) and is_map(attributes) do
    id = value(definition, :id)
    repeat = value(definition, :repeat, true)
    steps = value(definition, :steps)

    unless is_binary(id) and byte_size(id) in 1..128,
      do: raise(ArgumentError, "action course id must be a nonempty string up to 128 bytes")

    unless is_boolean(repeat), do: raise(ArgumentError, "action course repeat must be a boolean")

    unless is_list(steps) and steps != [],
      do: raise(ArgumentError, "action course steps must be a nonempty list")

    normalized = Enum.map(steps, &normalize_step!(&1, attributes))

    %{
      id: id,
      repeat: repeat,
      steps: normalized
    }
  end

  def validate_course!(_definition, _attributes),
    do: raise(ArgumentError, "action course must be a map")

  @doc false
  def start_course(definition, attributes, started_at)
      when is_map(definition) and is_map(attributes) and is_number(started_at) do
    course = validate_course!(definition, attributes)
    origin = Map.new(attributes, fn {name, config} -> {name, config.value} end)

    boundaries =
      Map.new(attributes, fn {name, config} -> {name, Map.get(config, :boundaries)} end)

    base_rates =
      Map.new(attributes, fn {name, config} -> {name, Map.get(config, :change_rate_base)} end)

    course =
      Map.merge(course, %{
        origin: origin,
        boundaries: boundaries,
        base_rates: base_rates,
        started_at: started_at,
        progress: %{
          sampled_at: started_at,
          step_index: 0,
          step_elapsed_ms: 0,
          resolved_actions: nil,
          cycle: 0,
          zero_duration_steps: 0,
          completed?: false,
          invalid_reason: nil
        }
      })

    case sample_course(course, started_at) do
      %{invalid_reason: reason} -> {:error, reason}
      _valid_sample -> {:ok, course}
    end
  rescue
    error in ArgumentError -> {:error, error.message}
  end

  def start_course(_definition, _attributes, _started_at), do: {:error, "invalid action course"}

  @doc false
  def sample_course(
        %{origin: origin, steps: steps, repeat: repeat, started_at: started_at} = course,
        now_ms
      )
      when is_number(now_ms) do
    elapsed_ms = max(now_ms - started_at, 0)

    if repeat do
      sample_repeating_cycle(steps, origin, elapsed_ms, elapsed_ms, course)
    else
      {values, rates, _remaining, completed?, invalid_reason} =
        run_steps(steps, origin, elapsed_ms, course)

      %{values: values, change_rates: rates, completed?: completed?}
      |> maybe_put_invalid_reason(invalid_reason)
    end
  end

  def sample_course(_course, _now_ms), do: raise(ArgumentError, "now_ms must be a number")

  @doc false
  def advance_course(course, current_values, now_ms)
      when is_map(course) and is_map(current_values) and is_number(now_ms) do
    progress = course.progress
    effective_now = max(now_ms, progress.sampled_at)
    elapsed_ms = effective_now - progress.sampled_at

    {values, change_rates, progress} =
      advance_progress(course, current_values, elapsed_ms, progress)

    progress = %{progress | sampled_at: effective_now}
    course = Map.put(course, :progress, progress)

    result = %{
      values: values,
      change_rates: change_rates,
      completed?: progress.completed?,
      course: course
    }

    maybe_put_invalid_reason(result, Map.get(progress, :invalid_reason))
  end

  def advance_course(_course, _current_values, _now_ms),
    do: raise(ArgumentError, "invalid action course advancement arguments")

  @doc false
  def course_to_json_map(course) do
    %{
      "id" => course.id,
      "started_at" => course.started_at,
      "origin" => string_keys(course.origin),
      "repeat" => course.repeat,
      "steps" => Enum.map(course.steps, &step_json/1)
    }
  end

  defp sample_repeating_cycle(steps, values, remaining, previous_remaining, course) do
    {next_values, rates, remaining, finished?, invalid_reason} =
      run_steps(steps, values, remaining, course)

    cond do
      remaining == :end_course ->
        %{values: next_values, change_rates: zero_rates(next_values), completed?: true}

      not is_nil(invalid_reason) ->
        %{values: next_values, change_rates: zero_rates(next_values), completed?: true}
        |> Map.put(:invalid_reason, invalid_reason)

      not finished? ->
        %{values: next_values, change_rates: rates, completed?: false}

      remaining == previous_remaining ->
        # A zero-duration cycle cannot consume elapsed time; treat it as inert
        # so the runtime does not keep scheduling ticks for a course that cannot advance.
        %{values: next_values, change_rates: zero_rates(next_values), completed?: true}

      remaining <= 0 ->
        %{values: next_values, change_rates: zero_rates(next_values), completed?: false}

      true ->
        sample_repeating_cycle(steps, next_values, remaining, remaining, course)
    end
  end

  defp run_steps([], values, remaining, _course),
    do: {values, zero_rates(values), remaining, true, nil}

  defp run_steps([step | rest], values, remaining, course) do
    case resolve_actions(step.actions, values, course) do
      {:error, reason} ->
        {values, zero_rates(values), remaining, true, reason}

      {:ok, resolved} ->
        case zero_action_policy(resolved) do
          :end_course ->
            {values, zero_rates(values), :end_course, true, nil}

          :skip_step ->
            run_steps(rest, values, remaining, course)

          nil ->
            durations = Enum.map(resolved, & &1.duration_ms)

            step_duration =
              if step.completion == :all,
                do: Enum.max(durations),
                else: Enum.min(durations)

            if step_duration == 0 do
              run_steps(rest, values, remaining, course)
            else
              elapsed = min(remaining, step_duration)
              {next_values, rates} = sample_actions(resolved, values, elapsed, course)

              if remaining < step_duration do
                {next_values, rates, 0, false, nil}
              else
                run_steps(rest, next_values, remaining - step_duration, course)
              end
            end
        end
    end
  end

  defp resolve_actions(actions, values, course) do
    Enum.reduce_while(actions, {:ok, []}, fn action, {:ok, resolved} ->
      resolution =
        try do
          resolve_action(action, values, course)
        rescue
          ArithmeticError -> {:error, "action factor resolution overflowed finite numeric range"}
        end

      case resolution do
        {:ok, resolved_action} -> {:cont, {:ok, [resolved_action | resolved]}}
        {:error, reason} -> {:halt, {:error, reason}}
      end
    end)
    |> case do
      {:ok, resolved} -> {:ok, Enum.reverse(resolved)}
      error -> error
    end
  end

  defp advance_progress(course, values, remaining_ms, progress) do
    cond do
      progress.completed? ->
        {values, zero_rates(values), progress}

      is_nil(progress.resolved_actions) ->
        step = Enum.at(course.steps, progress.step_index)

        case resolve_actions(step.actions, values, course) do
          {:error, reason} ->
            progress = %{progress | completed?: true, invalid_reason: reason}
            {values, zero_rates(values), progress}

          {:ok, resolved} ->
            duration = step_duration(step, resolved)

            case zero_action_policy(resolved) do
              :end_course ->
                {values, zero_rates(values), %{progress | completed?: true}}

              :skip_step ->
                progress = Map.update!(progress, :zero_duration_steps, &(&1 + 1))
                finish_progress_step(course, values, remaining_ms, progress)

              nil ->
                progress = Map.put(progress, :resolved_actions, resolved)

                if duration == 0 do
                  progress = Map.update!(progress, :zero_duration_steps, &(&1 + 1))
                  finish_progress_step(course, values, remaining_ms, progress)
                else
                  advance_progress_step(course, values, remaining_ms, progress, duration)
                end
            end
        end

      true ->
        step = Enum.at(course.steps, progress.step_index)
        duration = step_duration(step, progress.resolved_actions)
        advance_progress_step(course, values, remaining_ms, progress, duration)
    end
  end

  defp advance_progress_step(course, values, remaining_ms, progress, duration) do
    available_ms = duration - progress.step_elapsed_ms
    elapsed_ms = min(remaining_ms, available_ms)
    next_elapsed_ms = progress.step_elapsed_ms + elapsed_ms

    {values, change_rates} =
      advance_resolved_actions(
        progress.resolved_actions,
        values,
        progress.step_elapsed_ms,
        next_elapsed_ms,
        course
      )
    progress = %{progress | step_elapsed_ms: next_elapsed_ms, zero_duration_steps: 0}

    if next_elapsed_ms >= duration do
      finish_progress_step(course, values, remaining_ms - elapsed_ms, progress)
    else
      {values, change_rates, progress}
    end
  end

  defp finish_progress_step(course, values, remaining_ms, progress) do
    next_step_index = progress.step_index + 1

    cond do
      next_step_index < length(course.steps) ->
        next_progress = reset_progress_step(progress, next_step_index)
        advance_progress(course, values, remaining_ms, next_progress)

      not course.repeat ->
        {values, zero_rates(values), %{progress | completed?: true}}

      progress.zero_duration_steps >= length(course.steps) ->
        {values, zero_rates(values), %{progress | completed?: true}}

      true ->
        next_progress =
          progress
          |> reset_progress_step(0)
          |> Map.update!(:cycle, &(&1 + 1))

        advance_progress(course, values, remaining_ms, next_progress)
    end
  end

  defp reset_progress_step(progress, step_index) do
    %{
      progress
      | step_index: step_index,
        step_elapsed_ms: 0,
        resolved_actions: nil
    }
  end

  defp step_duration(step, actions) do
    durations = Enum.map(actions, & &1.duration_ms)
    if step.completion == :all, do: Enum.max(durations), else: Enum.min(durations)
  end

  defp zero_action_policy(actions) do
    zeroed_actions = Enum.filter(actions, &(&1.amount == 0 and &1.duration_ms == 0))

    cond do
      Enum.any?(zeroed_actions, &(&1.on_zero == :end_course)) -> :end_course
      zeroed_actions != [] -> :skip_step
      true -> nil
    end
  end

  defp advance_resolved_actions(actions, values, elapsed_before, elapsed_after, course) do
    Enum.reduce(actions, {values, zero_rates(values)}, fn action, {next_values, rates} ->
      attribute = action.attribute
      value = Map.fetch!(next_values, attribute)
      action_elapsed_before = min(elapsed_before, action.duration_ms)
      action_elapsed_after = min(elapsed_after, action.duration_ms)
      action_elapsed = max(action_elapsed_after - action_elapsed_before, 0)
      projected = value + action.rate * (action_elapsed / 1000)
      bounds = Map.get(course.boundaries, attribute)
      {value, rate} = constrain(projected, action.rate, bounds)
      rate = if elapsed_after >= action.duration_ms, do: 0, else: rate

      {Map.put(next_values, attribute, value), Map.put(rates, attribute, rate)}
    end)
  end

  defp resolve_action(action, values, course) do
    attribute = action.attribute
    current = Map.fetch!(values, attribute)
    factors = Map.new(action.factors)
    amount_key = Enum.find([:add, :target], &Map.has_key?(factors, &1))
    rate_key = Enum.find([:rate, :base_rate], &Map.has_key?(factors, &1))

    amount =
      case amount_key do
        :add -> Map.fetch!(factors, :add)
        :target -> Map.fetch!(factors, :target) - current
        nil -> nil
      end

    rate =
      case rate_key do
        :rate -> Map.fetch!(factors, :rate)
        :base_rate -> Map.fetch!(course.base_rates, attribute) * Map.fetch!(factors, :base_rate)
        nil -> nil
      end

    duration = Map.get(factors, :milliseconds)

    case derive_factors(amount, rate, duration) do
      {:ok, {amount, rate, duration}} ->
        boundary_policy = Keyword.get(action.options, :on_boundary, :clamp)
        bounds = Map.get(course.boundaries, attribute)

        boundary_time =
          if boundary_policy == :stop_action,
            do: time_to_boundary(current, rate, bounds)

        duration = if is_number(boundary_time), do: min(duration, boundary_time), else: duration

        {:ok,
         %{
           attribute: attribute,
           amount: amount,
           rate: rate,
           duration_ms: duration,
           boundary_policy: boundary_policy,
           on_zero: Keyword.get(action.options, :on_zero, :skip_step)
         }}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp derive_factors(amount, _rate, duration) when not is_nil(amount) and not is_nil(duration) do
    if finite?(amount) and finite_positive?(duration) do
      rate = amount / duration * 1000

      if finite?(rate),
        do: {:ok, {amount, rate, duration}},
        else: {:error, "derived rate must be finite"}
    else
      {:error, factor_value_error(amount, duration)}
    end
  end

  defp derive_factors(_amount, rate, duration) when not is_nil(rate) and not is_nil(duration) do
    if finite?(rate) and finite_positive?(duration) do
      amount = rate * (duration / 1000)

      if finite?(amount),
        do: {:ok, {amount, rate, duration}},
        else: {:error, "derived amount must be finite"}
    else
      {:error, factor_value_error(rate, duration)}
    end
  end

  defp derive_factors(amount, rate, nil) when not is_nil(amount) and not is_nil(rate) do
    cond do
      not finite?(amount) -> {:error, "amount must be finite"}
      not finite?(rate) -> {:error, "rate magnitude must be finite"}
      rate <= 0 -> {:error, "rate magnitude must be positive"}
      amount == 0 -> {:ok, {0, 0, 0}}
      true ->
        signed_rate = if amount < 0, do: -rate, else: rate
        duration = abs(amount / rate) * 1000

        if finite_positive?(duration),
          do: {:ok, {amount, signed_rate, duration}},
          else: {:error, "derived duration must be finite and positive"}
    end
  end

  defp derive_factors(_amount, _rate, _duration),
    do: {:error, "action must supply two distinct factor categories"}

  defp finite?(value) when is_number(value),
    do: value == value and abs(value) <= 1.7976931348623157e308

  defp finite?(_value), do: false

  defp finite_positive?(value), do: finite?(value) and value > 0

  defp factor_value_error(value, _duration) when not is_number(value),
    do: "action factor must be numeric"

  defp factor_value_error(value, duration) do
    cond do
      not finite?(value) -> "action factor must be finite"
      not finite?(duration) -> "milliseconds must be finite"
      duration <= 0 -> "milliseconds must be positive"
      true -> "action factor is invalid"
    end
  end

  defp sample_actions(actions, values, elapsed_ms, course) do
    Enum.reduce(actions, {values, zero_rates(values)}, fn action, {next_values, rates} ->
      name = action.attribute
      start = Map.fetch!(values, name)
      elapsed = min(elapsed_ms, action.duration_ms)
      projected = start + action.rate * (elapsed / 1000)
      bounds = Map.get(course.boundaries, name)
      {value, rate} = constrain(projected, action.rate, bounds)
      rate = if elapsed >= action.duration_ms, do: 0, else: rate
      {Map.put(next_values, name, value), Map.put(rates, name, rate)}
    end)
  end

  defp time_to_boundary(_value, _rate, nil), do: nil

  defp time_to_boundary(value, rate, {_minimum, maximum}) when rate > 0,
    do: Kernel.max((maximum - value) / rate * 1000, 0)

  defp time_to_boundary(value, rate, {minimum, _maximum}) when rate < 0,
    do: Kernel.max((minimum - value) / rate * 1000, 0)

  defp time_to_boundary(_value, _rate, _bounds), do: nil

  defp constrain(value, rate, {minimum, maximum}) do
    value = min(max(value, minimum), maximum)

    rate =
      if (value <= minimum and rate < 0) or (value >= maximum and rate > 0), do: 0, else: rate

    {value, rate}
  end

  defp constrain(value, rate, _bounds), do: {value, rate}

  defp normalize_step!(
         %{__lush_step__: true, actions: actions, completion: completion},
         attributes
       ) do
    normalized = Enum.map(actions, &normalize_action!(&1, attributes))
    ensure_distinct_attributes!(normalized)
    %{actions: normalized, completion: completion}
  end

  defp normalize_step!(%{actions: actions, completion: completion}, attributes)
       when is_list(actions) and completion in [:all, :any] do
    normalized = Enum.map(actions, &normalize_action!(&1, attributes))
    ensure_distinct_attributes!(normalized)
    %{actions: normalized, completion: completion}
  end

  defp normalize_step!(action, attributes) do
    normalized = normalize_action!(action, attributes)
    %{actions: [normalized], completion: :all}
  end

  defp normalize_action!(
         %{__lush_action__: true, attribute: name, factors: factors, options: options},
         attributes
       ) do
    config =
      Map.get(attributes, name) ||
        raise ArgumentError, "action references unknown attribute #{inspect(name)}"

    if Enum.any?(factors, fn {key, _} -> key == :base_rate end) and
         not (is_number(Map.get(config, :change_rate_base)) and
                Map.get(config, :change_rate_base) > 0) do
      raise ArgumentError,
            "action using base_rate requires a positive change_rate_base for #{inspect(name)}"
    end

    validate_factors!(factors)
    validate_action_options!(options)
    Enum.each(factors, fn {_key, value} -> ensure_finite!(value, "action factor") end)
    validate_rate_magnitude!(name, factors, config)
    %{attribute: name, factors: factors, options: options}
  end

  defp normalize_action!(%{attribute: name, factors: factors, options: options}, attributes)
       when is_list(factors) and is_list(options) do
    normalize_action!(
      %{__lush_action__: true, attribute: name, factors: factors, options: options},
      attributes
    )
  end

  defp normalize_action!(_action, _attributes),
    do: raise(ArgumentError, "course steps must contain action descriptors")

  defp ensure_distinct_attributes!(actions) do
    names = Enum.map(actions, & &1.attribute)

    if length(names) != length(Enum.uniq(names)),
      do: raise(ArgumentError, "concurrent actions cannot control the same attribute")
  end

  defp validate_action_options!(options) do
    reject_unknown_options!(options, [:on_boundary, :on_zero], "action options")
    policy = Keyword.get(options, :on_boundary, :clamp)
    zero_policy = Keyword.get(options, :on_zero, :skip_step)

    unless policy in [:clamp, :stop_action],
      do: raise(ArgumentError, "on_boundary must be :clamp or :stop_action")

    unless zero_policy in [:skip_step, :end_course],
      do: raise(ArgumentError, "on_zero must be :skip_step or :end_course")
  end

  defp validate_factors!(factors) do
    unless Keyword.keyword?(factors),
      do: raise(ArgumentError, "action factors must be a keyword list")

    reject_duplicate_keys!(factors, "action factors")

    if length(factors) != 2,
      do: raise(ArgumentError, "an action requires exactly two factor entries")

    categories = Enum.map(factors, fn {key, _value} -> Map.get(@factor_categories, key) end)

    if Enum.any?(categories, &is_nil/1),
      do:
        raise(
          ArgumentError,
          "unknown action factor; use add, target, rate, base_rate, or milliseconds"
        )

    if length(Enum.uniq(categories)) != 2,
      do: raise(ArgumentError, "an action must specify two different factor categories")
  end

  defp validate_rate_magnitude!(attribute, factors, config) do
    amount_key = Enum.find([:add, :target], &Keyword.has_key?(factors, &1))
    rate_key = Enum.find([:rate, :base_rate], &Keyword.has_key?(factors, &1))

    if amount_key && rate_key do
      magnitude =
        case rate_key do
          :rate -> Keyword.fetch!(factors, :rate)
          :base_rate -> Map.fetch!(config, :change_rate_base) * Keyword.fetch!(factors, :base_rate)
        end

      unless finite?(magnitude) and magnitude > 0 do
        raise ArgumentError,
              "rate magnitude must be finite and positive for action on #{inspect(attribute)}"
      end
    end
  end

  defp reject_unknown_options!(options, allowed, label) do
    case Enum.find(Keyword.keys(options), &(&1 not in allowed)) do
      nil -> :ok
      key -> raise ArgumentError, "#{label} contains unknown option #{inspect(key)}"
    end
  end

  defp reject_duplicate_keys!(options, label) do
    keys = Keyword.keys(options)

    if length(keys) != length(Enum.uniq(keys)),
      do: raise(ArgumentError, "#{label} contains duplicate keys")
  end

  defp action_descriptor?(%{__lush_action__: true}), do: true
  defp action_descriptor?(_), do: false

  defp step_json(step),
    do: %{
      "actions" => Enum.map(step.actions, &action_json/1),
      "completion" => Atom.to_string(step.completion)
    }

  defp action_json(action),
    do: %{
      "attribute" => Atom.to_string(action.attribute),
      "factors" => Map.new(action.factors),
      "options" => Map.new(action.options)
    }

  defp zero_rates(values), do: Map.new(values, fn {name, _} -> {name, 0} end)
  defp string_keys(map), do: Map.new(map, fn {key, value} -> {Atom.to_string(key), value} end)
  defp maybe_put_invalid_reason(result, nil), do: result
  defp maybe_put_invalid_reason(result, reason), do: Map.put(result, :invalid_reason, reason)

  defp value(map, key, default \\ nil),
    do: Map.get(map, key, Map.get(map, Atom.to_string(key), default))

  defp ensure_finite!(value, name) when is_number(value) do
    if not (value == value and abs(value) <= 1.7976931348623157e308),
      do: raise(ArgumentError, "#{name} must be finite")
  end

  defp ensure_finite!(_value, name), do: raise(ArgumentError, "#{name} must be numeric")
end
