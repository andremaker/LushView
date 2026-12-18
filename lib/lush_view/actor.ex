defmodule LushView.Actor do
  @moduledoc """
  Parses and validates actor, attribute, vector, and control declarations.

  The normalized result uses string actor IDs and atom declaration names. Values
  and optional application options are preserved, while boundaries become
  `{minimum, maximum}` pairs.

  An attribute's `:on_boundary` sets the default action behavior at its limits.
  It accepts `:clamp` (the default) or `:stop_action`. A move may explicitly
  override that default with its own `:on_boundary` option.

  An omitted or nil `:change_rate_base` inherits the global
  `:default_change_rate_base` setting, which defaults to 10. Configure it with
  `config :lush_view, :default_change_rate_base, 20`. The setting is validated
  at compile time and copied into each attribute when its actor is created.
  Explicit attribute values take precedence. Changing the setting requires
  recompiling LushView.
  """

  @reserved_actor :__lush__
  @target_types [:attribute, :vector]

  alias LushView.ActionCourse

  @doc """
  Builds a move for an attribute or vector from two positional factors.

  Supply two distinct categories from amount (`add/1` or `target/1`),
  rate (`flat_rate/1,2` or `base_rate/1,2`), and time (`milliseconds/1`).
  The remaining factor is derived. Move options may follow as a fourth argument.

      attr_move(:opacity, target(0), milliseconds(500))
      attr_move(:y, flat_rate(12, acceleration: -32), milliseconds(750))
  """
  def attr_move(attribute, first, second),
    do: attr_move(attribute, first, second, [])

  def attr_move(attribute, first, second, options) when is_list(options) do
    {first, first_options} = unpack_factor(first)
    {second, second_options} = unpack_factor(second)
    acceleration = first_options ++ second_options

    if Keyword.has_key?(options, :acceleration) or length(acceleration) > 1,
      do: raise(ArgumentError, "acceleration must be supplied on one rate factor")

    ActionCourse.attr_move(attribute, first, second, options ++ acceleration)
  end

  defp unpack_factor({key, value}), do: {{key, value}, []}

  defp unpack_factor({key, value, [acceleration: acceleration]})
       when key in [:rate, :base_rate],
       do: {{key, value}, [acceleration: acceleration]}

  defp unpack_factor(_), do: raise(ArgumentError, "expected a factor")

  @doc "Declares a relative numerical amount."
  def add(value), do: numerical_factor!(:add, value)

  @doc "Declares an absolute target value."
  def target(value), do: numerical_factor!(:target, value)

  @doc """
  Declares a numerical rate per second.

  The optional `:acceleration` is a signed, absolute change in attribute units
  per second squared. When an amount and a rate are supplied, the move uses
  the earliest nonnegative time at which the amount is reached. An unreachable
  amount is invalid.
  """
  def flat_rate(value, options \\ []), do: rate_factor!(:rate, value, options)

  @doc """
  Declares a multiplier of the attribute's `:change_rate_base`.

  The optional `:acceleration` uses absolute attribute units per second squared
  and does not scale with the base rate.
  """
  def base_rate(value, options \\ []), do: rate_factor!(:base_rate, value, options)

  defp rate_factor!(key, value, options) do
    unless Keyword.keyword?(options) and Keyword.keys(options) in [[], [:acceleration]],
      do: raise(ArgumentError, "rate options must contain only :acceleration")

    factor = numerical_factor!(key, value)

    case Keyword.fetch(options, :acceleration) do
      :error -> factor
      {:ok, acceleration} ->
        numerical_factor!(:acceleration, acceleration)
        {key, value, [acceleration: acceleration]}
    end
  end

  @doc "Declares a positive duration in milliseconds."
  def milliseconds(value) do
    unless finite_number?(value) and value > 0,
      do: raise(ArgumentError, "milliseconds must be a positive finite number")

    {:milliseconds, value}
  end

  defp numerical_factor!(key, value) do
    valid? =
      if is_tuple(value) do
        tuple_size(value) > 0 and Enum.all?(Tuple.to_list(value), &finite_number?/1)
      else
        finite_number?(value)
      end

    unless valid?, do: raise(ArgumentError, "#{key} must be a finite number or tuple of numbers")
    {key, value}
  end

  @doc "Validates actor/control declarations and returns normalized maps."
  def validate!(options) when is_list(options) do
    options = keyword_options!(options, "configuration")
    reject_unknown_keys!(options, [:actors, :controls], "configuration")
    actors = options |> Keyword.fetch!(:actors) |> normalize_actors!()
    controls = options |> Keyword.get(:controls, []) |> normalize_controls!(actors)
    %{actors: actors, controls: controls}
  rescue
    _error in KeyError -> raise ArgumentError, "configuration: missing required :actors option"
  end

  def validate!(_options),
    do: raise(ArgumentError, "configuration must be a keyword list")

  defp normalize_actors!(actors) do
    actors
    |> named_options!("actors")
    |> Enum.reduce(%{}, fn {name, options}, normalized ->
      if name == @reserved_actor, do: fail!("actor name", "name is reserved: :__lush__")
      name = actor_id!(name)

      if Map.has_key?(normalized, name),
        do: fail!("actors.#{name}", "duplicate actor name #{inspect(name)}")

      options = keyword_or_map_options!(options, "actors.#{name}")
      actor = normalize_actor!(name, options)
      Map.put(normalized, name, actor)
    end)
  end

  defp normalize_actor!(name, options) do
    default_base_rate = LushView.Config.default_change_rate_base()

    attributes =
      options |> Map.get(:attributes, %{}) |> normalize_attributes!(name, default_base_rate)
    vectors = options |> Map.get(:vectors, []) |> normalize_vectors!(name, attributes)
    initial_course = Map.get(options, :initial_course)
    correction = normalize_correction!(Map.get(options, :correction), "actors.#{name}.correction")

    extrapolation =
      normalize_extrapolation!(Map.get(options, :extrapolation), "actors.#{name}.extrapolation")

    normalized =
      options
      |> Map.drop([:attributes, :vectors, :initial_course, :correction, :extrapolation])
      |> Map.put(:attributes, attributes)
      |> Map.put(:vectors, vectors)
      |> maybe_put(:correction, correction)
      |> maybe_put(:extrapolation, extrapolation)

    if is_nil(initial_course) do
      normalized
    else
      Map.put(
        normalized,
        :initial_course,
        ActionCourse.validate_course!(initial_course, attributes, vectors)
      )
    end
  end

  defp normalize_correction!(nil, _path), do: nil

  defp normalize_correction!(mode, path) when mode in [:snap, :smooth],
    do: normalize_correction!(%{mode: mode}, path)

  defp normalize_correction!(config, path) when is_map(config) do
    case Enum.find(Map.keys(config), &(&1 not in [:mode, :time_constant_ms])) do
      nil -> :ok
      key -> fail!(path, "unknown option #{inspect(key)}")
    end

    case Map.get(config, :mode) do
      :snap ->
        if Map.has_key?(config, :time_constant_ms),
          do: fail!(path, "time_constant_ms is only available for :smooth")

        %{mode: :snap}

      :smooth ->
        time_constant = Map.get(config, :time_constant_ms, 100)
        validate_optional_rate!(time_constant, "#{path}.time_constant_ms", positive: true)

        if is_nil(time_constant),
          do: fail!("#{path}.time_constant_ms", "must be a positive finite number")

        %{mode: :smooth, time_constant_ms: time_constant}

      _ ->
        fail!("#{path}.mode", "must be :snap or :smooth")
    end
  end

  defp normalize_correction!(_config, path),
    do: fail!(path, "must be :snap, :smooth, or a correction map")

  defp normalize_extrapolation!(nil, _path), do: nil

  defp normalize_extrapolation!(%{max_ms: max_ms} = config, path) when map_size(config) == 1 do
    validate_number!(max_ms, "#{path}.max_ms")
    if max_ms <= 0, do: fail!("#{path}.max_ms", "must be a positive finite number")
    %{max_ms: max_ms}
  end

  defp normalize_extrapolation!(_config, path),
    do: fail!(path, "must be a map containing a positive max_ms")

  defp normalize_attributes!(attributes, actor, default_base_rate) do
    attributes
    |> named_options!("actors.#{actor}.attributes")
    |> Enum.reduce(%{}, fn {name, definition}, normalized ->
      path = "actors.#{actor}.attributes.#{name}"
      validate_name!(name, "#{path} name")
      if name == @reserved_actor, do: fail!(path, "name is reserved: :__lush__")

      if Map.has_key?(normalized, name),
        do: fail!(path, "duplicate attribute name #{inspect(name)}")

      unless is_map(definition), do: fail!(path, "must be an explicit map containing :value")

      unless Map.has_key?(definition, :value),
        do: fail!(path, "must be an explicit map containing :value")

      validate_number!(Map.fetch!(definition, :value), "#{path}.value")

      definition = Map.put_new(definition, :change_rate_base, default_base_rate)
      definition =
        if is_nil(definition.change_rate_base),
          do: Map.put(definition, :change_rate_base, default_base_rate),
          else: definition

      validate_optional_rate!(definition.change_rate_base, "#{path}.change_rate_base",
        positive: true
      )

      validate_optional_rate!(Map.get(definition, :change_rate), "#{path}.change_rate")
      boundaries = normalize_boundaries!(Map.get(definition, :boundaries), "#{path}.boundaries")
      unless Map.get(definition, :on_boundary, :clamp) in [:clamp, :stop_action],
        do: fail!("#{path}.on_boundary", "must be :clamp or :stop_action")

      definition =
        definition
        |> Map.delete(:boundaries)
        |> maybe_put(:boundaries, boundaries)

      Map.put(normalized, name, definition)
    end)
  end

  defp normalize_vectors!(vectors, actor, attributes) do
    vectors
    |> named_options!("actors.#{actor}.vectors")
    |> Enum.reduce(%{}, fn {name, members}, normalized ->
      path = "actors.#{actor}.vectors.#{name}"
      validate_name!(name, "#{path} name")
      if name == @reserved_actor, do: fail!(path, "name is reserved: :__lush__")
      if Map.has_key?(normalized, name), do: fail!(path, "duplicate vector name #{inspect(name)}")

      unless is_tuple(members) and tuple_size(members) > 0,
        do: fail!(path, "must contain a nonempty tuple of attributes")

      member_names = Tuple.to_list(members)

      Enum.each(member_names, &validate_name!(&1, "#{path} member"))

      case Enum.find(member_names, fn member -> Enum.count(member_names, &(&1 == member)) > 1 end) do
        nil -> :ok
        duplicate -> fail!(path, "contains duplicate vector member #{inspect(duplicate)}")
      end

      Enum.each(member_names, fn member ->
        definition =
          Map.get(attributes, member) ||
            fail!(path, "references unknown attribute #{inspect(member)}")

        unless is_number(Map.get(definition, :change_rate_base)) and
                 finite_number?(Map.get(definition, :change_rate_base)) and
                 Map.get(definition, :change_rate_base) > 0 do
          fail!(
            "actors.#{actor}.attributes.#{member}.change_rate_base",
            "is required and must be a positive finite number for vector members"
          )
        end
      end)

      Map.put(normalized, name, members)
    end)
  end

  defp normalize_controls!(controls, actors) do
    controls
    |> named_options!("controls")
    |> Enum.reduce(%{}, fn {name, options}, normalized ->
      path = "controls.#{name}"
      validate_name!(name, "control name")
      if name == @reserved_actor, do: fail!(path, "name is reserved: :__lush__")

      if Map.has_key?(normalized, name),
        do: fail!(path, "duplicate control name #{inspect(name)}")

      options = keyword_or_map_options!(options, path)
      type = Map.get(options, :type)
      unless is_atom(type), do: fail!("#{path}.type", "must be an atom")
      enabled = Map.get(options, :enabled, true)
      unless is_boolean(enabled), do: fail!("#{path}.enabled", "must be a boolean")
      resume_held_keys = Map.get(options, :resume_held_keys, true)

      unless is_boolean(resume_held_keys),
        do: fail!("#{path}.resume_held_keys", "must be a boolean")

      options =
        options |> Map.put(:enabled, enabled) |> Map.put(:resume_held_keys, resume_held_keys)

      options = normalize_control_type!(type, options, actors, path)

      Map.put(normalized, name, options)
    end)
  end

  defp normalize_control_type!(:trigger, options, actors, path) do
    courses = Map.get(options, :courses)

    unless is_list(courses) and courses != [],
      do: fail!("#{path}.courses", "must be a nonempty list of {actor, course_definition} pairs")

    courses = Enum.map(courses, &normalize_trigger_course!(&1, actors, path))
    options |> Map.put(:courses, courses) |> Map.put(:inputs, [])
  end

  defp normalize_control_type!(:mousemove, options, actors, path) do
    mode = Map.get(options, :mode)

    unless mode in [:target, :displacement],
      do: fail!("#{path}.mode", "must be :target or :displacement")

    inputs = Map.get(options, :inputs)

    unless is_list(inputs) and length(inputs) == 1,
      do: mouse_vector_binding_error!(path)

    [binding] = inputs
    binding = normalize_binding!(binding, actors, path)
    inputs = [binding]

    case binding do
      {actor, :vector, vector} ->
        members = actors |> Map.fetch!(actor) |> Map.fetch!(:vectors) |> Map.fetch!(vector)
        unless tuple_size(members) == 2, do: mouse_vector_binding_error!(path)

      _other ->
        mouse_vector_binding_error!(path)
    end

    options |> Map.put(:mode, mode) |> Map.put(:inputs, inputs)
  end

  defp normalize_control_type!(:keyboard, options, actors, path) do
    inputs = normalize_control_inputs!(Map.get(options, :inputs), actors, path)

    button_set =
      case Map.fetch(options, :button_set) do
        {:ok, configured} -> normalize_button_set!(configured, inputs, actors, path)
        :error -> default_button_set(inputs, actors)
      end

    options |> Map.put(:inputs, inputs) |> Map.put(:button_set, button_set)
  end

  defp normalize_control_type!(_type, options, actors, path) do
    inputs = normalize_control_inputs!(Map.get(options, :inputs), actors, path)

    if Map.has_key?(options, :button_set),
      do: fail!("#{path}.button_set", "is only valid for :keyboard controls")

    Map.put(options, :inputs, inputs)
  end

  defp default_button_set(inputs, actors) do
    compatible_vectors =
      Enum.filter(inputs, fn
        {actor, :vector, vector} ->
          tuple_size(Map.fetch!(Map.fetch!(actors, actor).vectors, vector)) == 2

        _other ->
          false
      end)

    case compatible_vectors do
      [_single_vector] -> :arrows
      _no_unique_default -> nil
    end
  end

  defp normalize_control_inputs!(inputs, actors, path) do
    unless is_list(inputs) and inputs != [],
      do: fail!("#{path}.inputs", "must be a nonempty list of inputs")

    Enum.map(inputs, &normalize_binding!(&1, actors, path))
  end

  defp normalize_trigger_course!({actor, definition}, actors, path)
       when (is_atom(actor) or is_binary(actor)) and is_map(definition) do
    actor = actor_id!(actor)

    actor_config =
      Map.get(actors, actor) ||
        fail!("#{path}.courses", "references unknown actor #{inspect(actor)}")

    {actor,
     ActionCourse.validate_course!(definition, actor_config.attributes, actor_config.vectors)}
  end

  defp normalize_trigger_course!(_course, _actors, path),
    do: fail!("#{path}.courses", "each entry must be an {actor, course_definition} pair")

  defp mouse_vector_binding_error!(path),
    do:
      fail!(
        "#{path}.inputs",
        "must contain one vector binding containing exactly two attributes"
      )

  defp normalize_button_set!(scheme, inputs, actors, path)
       when scheme in [:arrows, :wasd] do
    vector_inputs = Enum.filter(inputs, fn {_actor, type, _name} -> type == :vector end)

    compatible_vectors =
      Enum.filter(vector_inputs, fn {actor, :vector, vector} ->
        tuple_size(Map.fetch!(Map.fetch!(actors, actor).vectors, vector)) == 2
      end)

    case compatible_vectors do
      [_single_vector] ->
        scheme

      [] ->
        fail!(
          "#{path}.button_set",
          "#{inspect(scheme)} requires one declared two-dimension vector input"
        )

      _multiple_vectors ->
        fail!(
          "#{path}.button_set",
          "#{inspect(scheme)} is ambiguous across declared vector inputs"
        )
    end
  end

  defp normalize_button_set!(bindings, inputs, actors, path)
       when is_list(bindings) and bindings != [] do
    normalized = Enum.map(bindings, &normalize_button_binding!(&1, inputs, actors, path))

    duplicates =
      normalized
      |> Enum.map(fn
        {key, _amount} -> {:scalar, key}
        {key, dimension, _amount} -> {:vector, key, dimension}
      end)

    case Enum.find(duplicates, &(Enum.count(duplicates, fn duplicate -> duplicate == &1 end) > 1)) do
      nil ->
        normalized

      {:scalar, key} ->
        fail!("#{path}.button_set", "contains duplicate scalar key mapping #{inspect(key)}")

      {:vector, key, dimension} ->
        fail!(
          "#{path}.button_set",
          "contains duplicate key/dimension mapping #{inspect(key)}/#{inspect(dimension)}"
        )
    end
  end

  defp normalize_button_set!(_bindings, _inputs, _actors, path),
    do:
      fail!(
        "#{path}.button_set",
        "must be :arrows, :wasd, or a nonempty list of key mappings"
      )

  defp normalize_button_binding!({key, amount}, inputs, _actors, path) do
    key = normalize_button_key!(key, path)
    validate_button_key!(key, amount, path)

    scalar_inputs = Enum.filter(inputs, fn {_actor, type, _name} -> type == :attribute end)

    case scalar_inputs do
      [_single_scalar] ->
        {key, amount}

      [] ->
        fail!("#{path}.button_set", "scalar key mapping requires a declared scalar input")

      _multiple_scalars ->
        fail!("#{path}.button_set", "scalar key mapping is ambiguous across declared inputs")
    end
  end

  defp normalize_button_binding!({key, dimension, amount}, inputs, actors, path) do
    key = normalize_button_key!(key, path)
    validate_button_key!(key, amount, path)
    dimension = declared_dimension!(dimension, path)

    matching_vectors =
      Enum.filter(inputs, fn
        {actor, :vector, vector} ->
          dimension in Tuple.to_list(Map.fetch!(Map.fetch!(actors, actor).vectors, vector))

        _other ->
          false
      end)

    case matching_vectors do
      [_single_vector] ->
        {key, dimension, amount}

      [] ->
        fail!(
          "#{path}.button_set",
          "dimension #{inspect(dimension)} is not a member of a declared vector input"
        )

      _multiple_vectors ->
        fail!(
          "#{path}.button_set",
          "vector dimension #{inspect(dimension)} is ambiguous across declared inputs"
        )
    end
  end

  defp normalize_button_binding!(_binding, _inputs, _actors, path),
    do:
      fail!("#{path}.button_set", "each entry must be {key, amount} or {key, dimension, amount}")

  defp normalize_button_key!(key, _path) when is_atom(key), do: Atom.to_string(key)
  defp normalize_button_key!(key, _path) when is_binary(key), do: key

  defp normalize_button_key!({:mouse_button, button}, _path)
       when button in [:left, :middle, :right],
       do: {:mouse_button, button}

  defp normalize_button_key!({:mouse_button, _button}, path),
    do: fail!("#{path}.button_set", "mouse button key must be :left, :middle, or :right")

  defp normalize_button_key!(_key, path),
    do:
      fail!(
        "#{path}.button_set",
        "key must be a nonempty string, atom, or tagged mouse button"
      )

  defp validate_button_key!(key, amount, path) do
    if key == "", do: fail!("#{path}.button_set", "key must be a nonempty string or atom")

    unless finite_number?(amount) and amount >= -1 and amount <= 1 do
      fail!("#{path}.button_set", "amount must be a finite number between -1 and 1")
    end
  end

  defp declared_dimension!(dimension, _path) when is_atom(dimension), do: dimension

  defp declared_dimension!(dimension, path) when is_binary(dimension) do
    String.to_existing_atom(dimension)
  rescue
    ArgumentError -> fail!("#{path}.button_set", "unknown vector dimension #{inspect(dimension)}")
  end

  defp declared_dimension!(dimension, path),
    do:
      fail!(
        "#{path}.button_set",
        "dimension must be an atom or string, got #{inspect(dimension)}"
      )

  defp normalize_binding!({actor, type, name}, actors, path)
       when (is_atom(actor) or is_binary(actor)) and type in @target_types and is_atom(name) do
    actor = actor_id!(actor)
    if name == @reserved_actor, do: fail!("#{path}.inputs", "name is reserved: :__lush__")

    actor_config =
      Map.get(actors, actor) ||
        fail!("#{path}.inputs", "references unknown actor #{inspect(actor)}")

    namespace = if type == :attribute, do: :attributes, else: :vectors

    unless Map.has_key?(Map.fetch!(actor_config, namespace), name) do
      fail!(
        "#{path}.inputs",
        "references unknown #{type} #{inspect(name)} on actor #{inspect(actor)}"
      )
    end

    {actor, type, name}
  end

  defp normalize_binding!(_input, _actors, path),
    do: fail!("#{path}.inputs", "each input must be {actor, :attribute | :vector, name}")

  @doc false
  def actor_id!(id) when is_atom(id) and not is_nil(id), do: actor_id!(Atom.to_string(id))
  def actor_id!(id) when is_binary(id) and byte_size(id) > 0 and id != "__lush__", do: id

  def actor_id!(_id),
    do: raise(ArgumentError, "actor ID must be a nonempty string other than __lush__")

  defp normalize_boundaries!(nil, _path), do: nil

  defp normalize_boundaries!(%Range{first: first, last: last, step: step}, _path)
       when is_integer(first) and is_integer(last) and step == 1 and first <= last,
       do: {first, last}

  defp normalize_boundaries!(%Range{}, path),
    do: fail!(path, "must be an ascending integer range or numeric endpoint pair")

  defp normalize_boundaries!({minimum, maximum}, path),
    do: normalize_boundary_pair!(minimum, maximum, path)

  defp normalize_boundaries!([minimum, maximum], path),
    do: normalize_boundary_pair!(minimum, maximum, path)

  defp normalize_boundaries!(_boundaries, path),
    do: fail!(path, "must be an ascending integer range or numeric endpoint pair")

  defp normalize_boundary_pair!(minimum, maximum, path) do
    validate_number!(minimum, path)
    validate_number!(maximum, path)
    if minimum > maximum, do: fail!(path, "minimum must not exceed maximum")
    {minimum, maximum}
  end

  defp validate_optional_rate!(value, path, opts \\ [])

  defp validate_optional_rate!(nil, _path, _opts), do: :ok

  defp validate_optional_rate!(value, path, opts) do
    validate_number!(value, path)

    if Keyword.get(opts, :positive, false) and value <= 0,
      do: fail!(path, "must be a positive finite number")
  end

  defp validate_number!(value, path) do
    unless finite_number?(value), do: fail!(path, "must be a finite number")
  end

  defp finite_number?(value) when is_integer(value), do: true

  defp finite_number?(value) when is_float(value),
    do: value == value and abs(value) <= 1.7976931348623157e308

  defp finite_number?(_value), do: false

  defp keyword_or_map_options!(options, path) when is_list(options) do
    options |> keyword_options!(path) |> Map.new()
  end

  defp keyword_or_map_options!(options, _path) when is_map(options), do: options

  defp keyword_or_map_options!(_options, path),
    do: fail!(path, "must be a keyword list or map")

  defp named_options!(options, path) when is_list(options) do
    unless Enum.all?(options, &match?({_, _}, &1)),
      do: fail!(path, "must be a list of named options")

    keys = Enum.map(options, &elem(&1, 0))

    case Enum.find(keys, fn key -> Enum.count(keys, &(&1 == key)) > 1 end) do
      nil ->
        options

      duplicate ->
        fail!(path, "contains duplicate #{named_option_label(path)} name #{inspect(duplicate)}")
    end
  end

  defp named_options!(options, _path) when is_map(options), do: Map.to_list(options)

  defp named_options!(_options, path),
    do: fail!(path, "must be a keyword list or map")

  defp named_option_label("actors"), do: "actor"
  defp named_option_label("controls"), do: "control"

  defp named_option_label(path) do
    cond do
      String.ends_with?(path, ".attributes") -> "attribute"
      String.ends_with?(path, ".vectors") -> "vector"
      true -> "option"
    end
  end

  defp keyword_options!(options, path) do
    unless Keyword.keyword?(options), do: fail!(path, "must be a keyword list")
    keys = Keyword.keys(options)

    case Enum.find(keys, fn key -> Enum.count(keys, &(&1 == key)) > 1 end) do
      nil -> options
      duplicate -> fail!(path, "contains duplicate option #{inspect(duplicate)}")
    end
  end

  defp reject_unknown_keys!(options, allowed, path) do
    case Enum.find(Keyword.keys(options), &(&1 not in allowed)) do
      nil -> :ok
      key -> fail!(path, "unknown option #{inspect(key)}")
    end
  end

  defp validate_name!(name, _path) when is_atom(name) and name != @reserved_actor, do: :ok

  defp validate_name!(@reserved_actor, path),
    do: fail!(path, "name is reserved: :__lush__")

  defp validate_name!(_name, path),
    do: fail!(path, "must be an atom")

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

  defp fail!(path, message),
    do: raise(ArgumentError, "#{path}: #{message}")
end
