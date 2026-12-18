defmodule LushView.ActionCourse do
  @moduledoc """
  Describes and samples ordered action courses over numeric attributes and
  dimension-compatible actor vectors.

  ## Action courses

  Courses contain sequential `steps`. A step can be one move or a concurrent
  group wrapped in `LushView.step/2`. Each move supplies two factors from
  amount, rate, and time. LushView derives the remaining factor.

      import LushView, only: [step: 2]
      import LushView.Actor, only: [attr_move: 3, target: 1, milliseconds: 1, base_rate: 1]

      LushView.lush(socket,
        actors: [
          circle: [
            attributes: %{
              x: %{value: 40, change_rate_base: 180, boundaries: 0..100},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            initial_course: %{
              id: "patrol",
              steps: [
                attr_move(:x, target(100), milliseconds(2_000)),
                step([
                  attr_move(:x, target(40), base_rate(1)),
                  attr_move(:opacity, target(0.5), milliseconds(800))
                ], completion: :all)
              ],
              repeat: true
            }
          ]
        ]
      )

  With `repeat: true`, the last step is followed by the first, starting from
  the attributes' current values. Targets are resolved when each move starts.
  With `repeat: false`, the course holds its final values.

  Use `completion: :all | :any` to control when a concurrent step advances.
  Unfinished moves are cancelled when the step advances. The move option
  `on_boundary: :clamp` keeps the timeline running at the boundary.
  `:stop_action` ends the move at the exact boundary value when it reaches one.
  Attributes supply the default policy through their own `:on_boundary` option.
  An explicit move option overrides the attribute default. The move's duration
  still applies when it ends before the boundary is reached.

  ## Replacing a course

  `LushView.set_action_course/3` begins the replacement at the actor's current
  logical values and returns `{:ok, socket}` or `{:error, reason, socket}`.

      case LushView.set_action_course(socket, :circle, %{
             id: "return",
             steps: [LushView.Actor.attr_move(:x, LushView.Actor.target(40), LushView.Actor.milliseconds(800))],
             repeat: false
           }) do
        {:ok, socket} -> {:noreply, socket}
        {:error, reason, socket} -> {:noreply, put_flash(socket, :error, inspect(reason))}
      end

  The active course is included in actor samples and browser snapshots. The
  browser executes its steps locally and presents values through
  `LushView.actor_bindings/2` without waiting for another server sample.
  """

  @factor_categories %{
    add: :amount,
    target: :amount,
    rate: :rate,
    base_rate: :rate,
    milliseconds: :time
  }

  @doc false
  def attr_move(attribute, {_, _} = first, {_, _} = second, options)
      when is_atom(attribute) and is_list(options) do
    factors = [first, second]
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

  def attr_move(_attribute, _first, _second, _options),
    do: raise(ArgumentError, "transition expects an atom attribute and two factors")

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
  def validate_course!(definition, attributes, vectors \\ %{})

  def validate_course!(definition, attributes, vectors)
      when is_map(definition) and is_map(attributes) do
    vectors = normalize_vector_definitions!(vectors)
    id = value(definition, :id)
    repeat = value(definition, :repeat, true)
    steps = value(definition, :steps)

    unless is_binary(id) and byte_size(id) in 1..128,
      do: raise(ArgumentError, "action course id must be a nonempty string up to 128 bytes")

    unless is_boolean(repeat), do: raise(ArgumentError, "action course repeat must be a boolean")

    unless is_list(steps) and steps != [],
      do: raise(ArgumentError, "action course steps must be a nonempty list")

    normalized = Enum.map(steps, &normalize_step!(&1, attributes, vectors))

    %{
      id: id,
      repeat: repeat,
      steps: normalized
    }
  end

  def validate_course!(_definition, _attributes, _vectors),
    do: raise(ArgumentError, "action course must be a map")

  @doc false
  def start_course(definition, attributes, started_at, vectors \\ %{})

  def start_course(definition, attributes, started_at, vectors)
      when is_map(definition) and is_map(attributes) and is_number(started_at) do
    course = validate_course!(definition, attributes, vectors)
    origin = Map.new(attributes, fn {name, config} -> {name, config.value} end)

    boundaries =
      Map.new(attributes, fn {name, config} -> {name, Map.get(config, :boundaries)} end)

    boundary_policies =
      attributes
      |> Enum.filter(fn {_name, config} -> Map.get(config, :on_boundary) == :stop_action end)
      |> Map.new(fn {name, _config} -> {name, :stop_action} end)

    base_rates =
      Map.new(attributes, fn {name, config} -> {name, Map.get(config, :change_rate_base)} end)

    course =
      Map.merge(course, %{
        origin: origin,
        boundaries: boundaries,
        boundary_policies: boundary_policies,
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

  def start_course(_definition, _attributes, _started_at, _vectors),
    do: {:error, "invalid action course"}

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
  def progress(%{progress: progress, steps: steps}) when is_map(progress) and is_list(steps) do
    step_index = Map.get(progress, :step_index)
    resolved_actions = Map.get(progress, :resolved_actions)
    step = if is_integer(step_index), do: Enum.at(steps, step_index)

    if is_map(step) and is_list(resolved_actions) do
      duration = step_duration(step, resolved_actions)
      step_elapsed = Map.get(progress, :step_elapsed_ms, 0)

      if finite?(step_elapsed) and step_elapsed >= 0 do
        %{
          cycle: Map.get(progress, :cycle, 0),
          step_index: step_index,
          remaining_ms: max(duration - step_elapsed, 0)
        }
      end
    end
  end

  def progress(_course), do: nil

  @doc false
  def compare_progress(first, second) do
    with {:ok, first} <- normalize_progress(first),
         {:ok, second} <- normalize_progress(second) do
      cond do
        first.cycle > second.cycle -> :ahead
        first.cycle < second.cycle -> :behind
        first.step_index > second.step_index -> :ahead
        first.step_index < second.step_index -> :behind
        first.remaining_ms < second.remaining_ms -> :ahead
        first.remaining_ms > second.remaining_ms -> :behind
        true -> :same
      end
    else
      _invalid -> :incomparable
    end
  end

  @doc false
  def valid_progress?(%{repeat: repeat, steps: steps}, progress)
      when is_boolean(repeat) and is_list(steps) do
    case normalize_progress(progress) do
      {:ok, %{cycle: cycle, step_index: step_index}} ->
        safe_integer?(cycle) and safe_integer?(step_index) and step_index < length(steps) and
          (repeat or cycle == 0)

      {:error, _reason} ->
        false
    end
  end

  def valid_progress?(_course, _progress), do: false

  @doc false
  def course_to_json_map(course) do
    %{
      "id" => course.id,
      "started_at" => course.started_at,
      "origin" => string_keys(course.origin),
      "boundary_policies" => string_keys(Map.get(course, :boundary_policies, %{})),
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
            step_duration = step_duration(step, resolved)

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
        {:ok, resolved_actions} ->
          {:cont, {:ok, Enum.reverse(resolved_actions) ++ resolved}}

        {:error, reason} ->
          {:halt, {:error, reason}}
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
    durations =
      actions
      |> Enum.group_by(& &1.group)
      |> Enum.map(fn {_group, components} ->
        Enum.max_by(components, & &1.duration_ms).duration_ms
      end)

    if step.completion == :all, do: Enum.max(durations), else: Enum.min(durations)
  end

  defp normalize_progress(progress) when is_map(progress) do
    cycle = Map.get(progress, :cycle, Map.get(progress, "cycle"))
    step_index = Map.get(progress, :step_index, Map.get(progress, "step_index"))
    remaining_ms = Map.get(progress, :remaining_ms, Map.get(progress, "remaining_ms"))

    if safe_integer?(cycle) and cycle >= 0 and safe_integer?(step_index) and step_index >= 0 and
         finite?(remaining_ms) and remaining_ms >= 0 do
      {:ok, %{cycle: cycle, step_index: step_index, remaining_ms: remaining_ms}}
    else
      {:error, :invalid_progress}
    end
  end

  defp normalize_progress(_progress), do: {:error, :invalid_progress}

  # Progress crosses JSON as JavaScript numbers. Values outside this range
  # cannot be represented as exact integers by the browser.
  defp safe_integer?(value),
    do: is_integer(value) and value <= 9_007_199_254_740_991

  defp zero_action_policy(actions) do
    zeroed_groups =
      actions
      |> Enum.group_by(& &1.group)
      |> Enum.filter(fn {_group, components} ->
        Enum.all?(components, &(&1.amount == 0 and &1.duration_ms == 0))
      end)

    cond do
      Enum.any?(zeroed_groups, fn {_group, components} ->
        Enum.any?(components, &(&1.on_zero == :end_course))
      end) ->
        :end_course

      zeroed_groups != [] ->
        :skip_step

      true ->
        nil
    end
  end

  defp advance_resolved_actions(actions, values, elapsed_before, elapsed_after, course) do
    Enum.reduce(actions, {values, zero_rates(values)}, fn action, {next_values, rates} ->
      attribute = action.attribute
      value = Map.fetch!(next_values, attribute)
      action_elapsed_before = min(elapsed_before, action.duration_ms)
      action_elapsed_after = min(elapsed_after, action.duration_ms)
      action_elapsed = max(action_elapsed_after - action_elapsed_before, 0)
      before_s = action_elapsed_before / 1000
      after_s = action_elapsed_after / 1000
      acceleration = Map.get(action, :acceleration, 0)
      projected = value + action.rate * (action_elapsed / 1000) +
        0.5 * acceleration * (after_s * after_s - before_s * before_s)
      bounds = Map.get(course.boundaries, attribute)
      {value, rate} = constrain(projected, action.rate + acceleration * after_s, bounds)
      {value, rate} = finish_action(value, rate, action, action_elapsed_after)

      {Map.put(next_values, attribute, value), Map.put(rates, attribute, rate)}
    end)
  end

  defp resolve_action(action, values, course) do
    factors = Map.new(action.factors)

    action.attributes
    |> Enum.with_index()
    |> Enum.reduce_while({:ok, []}, fn {attribute, index}, {:ok, resolved} ->
      current = Map.fetch!(values, attribute)
      amount_key = Enum.find([:add, :target], &Map.has_key?(factors, &1))
      rate_key = Enum.find([:rate, :base_rate], &Map.has_key?(factors, &1))

      amount =
        case amount_key do
          :add -> factor_component(Map.fetch!(factors, :add), index)
          :target -> factor_component(Map.fetch!(factors, :target), index) - current
          nil -> nil
        end

      rate =
        case rate_key do
          :rate ->
            factor_component(Map.fetch!(factors, :rate), index)

          :base_rate ->
            Map.fetch!(course.base_rates, attribute) *
              factor_component(Map.fetch!(factors, :base_rate), index)

          nil ->
            nil
        end

      duration = Map.get(factors, :milliseconds)

      acceleration = Keyword.get(action.options, :acceleration, 0)
      acceleration = if is_tuple(acceleration), do: elem(acceleration, index), else: acceleration

      case derive_motion_factors(amount, rate, duration, acceleration) do
        {:ok, {amount, rate, duration}} ->
          boundary_policy = Keyword.get(action.options, :on_boundary,
            Map.get(Map.get(course, :boundary_policies, %{}), attribute, :clamp))
          bounds = Map.get(course.boundaries, attribute)

          boundary =
            if boundary_policy == :stop_action,
              do: motion_boundary(current, rate, acceleration, bounds)

          {duration, stop_boundary} =
            case boundary do
              {time, value} when time <= duration -> {time, value}
              _ -> {duration, nil}
            end

          resolved_action = %{
            attribute: attribute,
            group: action.attribute,
            amount: amount,
            rate: rate,
            acceleration: acceleration,
            duration_ms: duration,
            boundary_policy: boundary_policy,
            stop_boundary: stop_boundary,
            on_zero: Keyword.get(action.options, :on_zero, :skip_step)
          }

          {:cont, {:ok, [resolved_action | resolved]}}

        {:error, reason} ->
          {:halt, {:error, reason}}
      end
    end)
    |> case do
      {:ok, resolved} -> {:ok, Enum.reverse(resolved)}
      error -> error
    end
  end

  defp factor_component(value, _index) when is_number(value), do: value
  defp factor_component(values, index) when is_list(values), do: Enum.at(values, index)

  defp derive_motion_factors(amount, rate, duration, acceleration) when acceleration == 0,
    do: derive_factors(amount, rate, duration)

  defp derive_motion_factors(nil, rate, duration, acceleration)
       when is_number(rate) and is_number(duration) do
    seconds = duration / 1000
    amount = rate * seconds + 0.5 * acceleration * seconds * seconds
    if finite_positive?(duration) and finite?(amount),
      do: {:ok, {amount, rate, duration}},
      else: {:error, "invalid accelerated duration or amount"}
  end

  defp derive_motion_factors(amount, rate, nil, acceleration)
       when is_number(amount) and is_number(rate) and rate > 0 do
    initial = if amount < 0, do: -rate, else: rate
    case motion_time(amount, initial, acceleration) do
      nil -> {:error, "target is unreachable with the given acceleration"}
      seconds -> {:ok, {amount, initial, seconds * 1000}}
    end
  end

  defp derive_motion_factors(_, _, _, _),
    do: {:error, "acceleration requires a rate factor"}

  defp motion_time(distance, rate, acceleration) do
    discriminant = rate * rate + 2 * acceleration * distance
    if discriminant >= 0 do
      root = :math.sqrt(discriminant)
      [(-rate + root) / acceleration, (-rate - root) / acceleration]
      |> Enum.filter(&(&1 >= 0))
      |> Enum.min(fn -> nil end)
    end
  end

  defp motion_boundary(_value, _rate, _acceleration, nil), do: nil

  defp motion_boundary(value, rate, acceleration, {minimum, maximum} = bounds) when acceleration == 0 do
    case time_to_boundary(value, rate, bounds) do
      nil -> nil
      time -> {time, if(rate > 0, do: maximum, else: minimum)}
    end
  end

  defp motion_boundary(value, rate, acceleration, {minimum, maximum}) do
    [minimum, maximum]
    |> Enum.map(fn boundary ->
      if boundary == value and
           ((boundary == minimum and (rate < 0 or (rate == 0 and acceleration < 0))) or
              (boundary == maximum and (rate > 0 or (rate == 0 and acceleration > 0)))) do
        {0, boundary}
      else
        discriminant = rate * rate + 2 * acceleration * (boundary - value)
        if discriminant >= 0 do
          root = :math.sqrt(discriminant)
          [(-rate + root) / acceleration, (-rate - root) / acceleration]
          |> Enum.filter(&(&1 > 0))
          |> Enum.min(fn -> nil end)
          |> case do
            nil -> nil
            seconds -> {seconds * 1000, boundary}
          end
        end
      end
    end)
    |> Enum.reject(&is_nil/1)
    |> Enum.min_by(&elem(&1, 0), fn -> nil end)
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
      not finite?(amount) ->
        {:error, "amount must be finite"}

      not finite?(rate) ->
        {:error, "rate magnitude must be finite"}

      rate <= 0 ->
        {:error, "rate magnitude must be positive"}

      amount == 0 ->
        {:ok, {0, 0, 0}}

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
      seconds = elapsed / 1000
      acceleration = Map.get(action, :acceleration, 0)
      projected = start + action.rate * seconds + 0.5 * acceleration * seconds * seconds
      bounds = Map.get(course.boundaries, name)
      {value, rate} = constrain(projected, action.rate + acceleration * seconds, bounds)
      {value, rate} = finish_action(value, rate, action, elapsed)
      {Map.put(next_values, name, value), Map.put(rates, name, rate)}
    end)
  end

  defp finish_action(_value, _rate, %{stop_boundary: boundary, duration_ms: duration}, elapsed)
       when not is_nil(boundary) and elapsed >= duration,
       do: {boundary, 0}

  defp finish_action(value, _rate, %{duration_ms: duration}, elapsed) when elapsed >= duration,
    do: {value, 0}

  defp finish_action(value, rate, _action, _elapsed), do: {value, rate}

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
         attributes,
         vectors
       ) do
    normalized = Enum.map(actions, &normalize_action!(&1, attributes, vectors))
    ensure_distinct_attributes!(normalized)
    %{actions: normalized, completion: completion}
  end

  defp normalize_step!(%{actions: actions, completion: completion}, attributes, vectors)
       when is_list(actions) and completion in [:all, :any] do
    normalized = Enum.map(actions, &normalize_action!(&1, attributes, vectors))
    ensure_distinct_attributes!(normalized)
    %{actions: normalized, completion: completion}
  end

  defp normalize_step!(action, attributes, vectors) do
    normalized = normalize_action!(action, attributes, vectors)
    %{actions: [normalized], completion: :all}
  end

  defp normalize_action!(
         %{__lush_action__: true, attribute: name, factors: factors, options: options},
         attributes,
         vectors
       ) do
    vector_factor? =
      Enum.any?(factors, fn {key, value} -> key != :milliseconds and is_tuple(value) end)

    {attribute_names, vector_action?} =
      cond do
        vector_factor? and is_list(Map.get(vectors, name)) and Map.get(vectors, name) != [] ->
          {Map.fetch!(vectors, name), true}

        vector_factor? ->
          raise ArgumentError, "vector action factors require a named actor vector"

        Map.has_key?(attributes, name) ->
          {[name], false}

        is_list(Map.get(vectors, name)) and Map.get(vectors, name) != [] ->
          {Map.fetch!(vectors, name), true}

        true ->
          raise ArgumentError, "action references unknown attribute #{inspect(name)}"
      end

    configs = Enum.map(attribute_names, &Map.fetch!(attributes, &1))

    validate_factors!(factors)
    validate_action_options!(options)
    if Keyword.has_key?(options, :acceleration) do
      unless Enum.any?([:rate, :base_rate], &Keyword.has_key?(factors, &1)),
        do: raise(ArgumentError, "acceleration requires a rate factor")
      acceleration = Keyword.fetch!(options, :acceleration)
      if is_tuple(acceleration) and
           (not vector_action? or tuple_size(acceleration) != length(attribute_names)),
        do: raise(ArgumentError, "acceleration vector must match the actor vector")
    end
    validate_factor_shapes!(name, factors, length(attribute_names), vector_action?)
    Enum.each(factors, fn {key, value} -> ensure_factor_finite!(key, value) end)

    factors = normalize_factor_vectors(factors)
    validate_required_base_rates!(name, factors, configs)
    validate_rate_magnitude!(name, factors, configs)
    %{attribute: name, attributes: attribute_names, factors: factors, options: options}
  end

  defp normalize_action!(
         %{attribute: name, factors: factors, options: options},
         attributes,
         vectors
       )
       when is_list(factors) and is_list(options) do
    normalize_action!(
      %{__lush_action__: true, attribute: name, factors: factors, options: options},
      attributes,
      vectors
    )
  end

  defp normalize_action!(_action, _attributes, _vectors),
    do: raise(ArgumentError, "course steps must contain action descriptors")

  defp ensure_distinct_attributes!(actions) do
    names = Enum.flat_map(actions, & &1.attributes)

    if length(names) != length(Enum.uniq(names)),
      do: raise(ArgumentError, "concurrent actions cannot control the same attribute")
  end

  defp validate_action_options!(options) do
    reject_unknown_options!(options, [:on_boundary, :on_zero, :acceleration], "action options")
    acceleration = Keyword.get(options, :acceleration, 0)
    valid? = if is_tuple(acceleration),
      do: tuple_size(acceleration) > 0 and Enum.all?(Tuple.to_list(acceleration), &finite?/1),
      else: finite?(acceleration)
    unless valid?, do: raise(ArgumentError, "acceleration must be finite")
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

  defp validate_rate_magnitude!(attribute, factors, configs) do
    amount_key = Enum.find([:add, :target], &Keyword.has_key?(factors, &1))
    rate_key = Enum.find([:rate, :base_rate], &Keyword.has_key?(factors, &1))

    if amount_key && rate_key do
      Enum.with_index(configs)
      |> Enum.each(fn {config, index} ->
        magnitude =
          case rate_key do
            :rate ->
              factor_component(Keyword.fetch!(factors, :rate), index)

            :base_rate ->
              Map.fetch!(config, :change_rate_base) *
                factor_component(Keyword.fetch!(factors, :base_rate), index)
          end

        unless finite?(magnitude) and magnitude > 0 do
          raise ArgumentError,
                "rate magnitude must be finite and positive for action on #{inspect(attribute)}"
        end
      end)
    end
  end

  defp validate_required_base_rates!(attribute, factors, configs) do
    if Keyword.has_key?(factors, :base_rate) do
      Enum.each(configs, fn config ->
        unless is_number(Map.get(config, :change_rate_base)) and
                 Map.get(config, :change_rate_base) > 0 do
          raise ArgumentError,
                "action using base_rate requires a positive change_rate_base for #{inspect(attribute)}"
        end
      end)
    end
  end

  defp validate_factor_shapes!(name, factors, dimensions, vector_action?) do
    Enum.each(factors, fn
      {:milliseconds, value} when is_number(value) ->
        :ok

      {:milliseconds, _value} ->
        raise ArgumentError, "milliseconds must be a scalar number"

      {key, value} when key in [:add, :target, :rate, :base_rate] and vector_action? ->
        unless is_tuple(value) and tuple_size(value) == dimensions do
          raise ArgumentError,
                "#{key} vector for #{inspect(name)} must be a tuple with #{dimensions} dimensions"
        end

      {key, value} when key in [:add, :target, :rate, :base_rate] ->
        if is_list(value) or is_tuple(value),
          do: raise(ArgumentError, "#{key} vector requires an action targeting an actor vector")
    end)
  end

  defp ensure_factor_finite!(key, value)
       when key in [:add, :target, :rate, :base_rate] and is_tuple(value) do
    value |> Tuple.to_list() |> Enum.each(&ensure_finite!(&1, "action factor"))
  end

  defp ensure_factor_finite!(_key, value), do: ensure_finite!(value, "action factor")

  defp normalize_factor_vectors(factors) do
    Enum.map(factors, fn
      {key, value} when key in [:add, :target, :rate, :base_rate] and is_tuple(value) ->
        {key, Tuple.to_list(value)}

      pair ->
        pair
    end)
  end

  defp normalize_vector_definitions!(vectors) when is_map(vectors) do
    Map.new(vectors, fn {name, members} -> {name, normalize_vector_members!(name, members)} end)
  end

  defp normalize_vector_definitions!(vectors) when is_list(vectors) do
    unless Keyword.keyword?(vectors),
      do: raise(ArgumentError, "vectors must be a keyword list or map")

    reject_duplicate_keys!(vectors, "vectors")
    Map.new(vectors, fn {name, members} -> {name, normalize_vector_members!(name, members)} end)
  end

  defp normalize_vector_definitions!(_vectors),
    do: raise(ArgumentError, "vectors must be a keyword list or map")

  defp normalize_vector_members!(_name, members) when is_tuple(members) do
    members = Tuple.to_list(members)

    if members == [], do: raise(ArgumentError, "actor vectors must be nonempty")
    members
  end

  defp normalize_vector_members!(_name, members) when is_list(members) and members != [],
    do: members

  defp normalize_vector_members!(name, _members),
    do: raise(ArgumentError, "vector #{inspect(name)} must be a nonempty tuple of attributes")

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
      "attributes" => Enum.map(action.attributes, &Atom.to_string/1),
      "factors" => Map.new(action.factors),
      "options" => Map.new(action.options, fn
        {:acceleration, value} when is_tuple(value) -> {:acceleration, Tuple.to_list(value)}
        pair -> pair
      end)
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
