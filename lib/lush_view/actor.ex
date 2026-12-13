defmodule LushView.Actor do
  @moduledoc """
  Parses and validates actor, attribute, vector, and control declarations.

  The normalized result uses maps keyed by actor and declaration atoms. Values
  and optional application options are preserved, while boundaries become
  `{minimum, maximum}` pairs.
  """

  @reserved_actor :__lush__
  @target_types [:attribute, :vector]

  alias LushView.ActionCourse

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
      validate_name!(name, "actor name")
      if name == @reserved_actor, do: fail!("actors.#{name}", "name is reserved: :__lush__")

      if Map.has_key?(normalized, name),
        do: fail!("actors.#{name}", "duplicate actor name #{inspect(name)}")

      options = keyword_or_map_options!(options, "actors.#{name}")
      actor = normalize_actor!(name, options)
      Map.put(normalized, name, actor)
    end)
  end

  defp normalize_actor!(name, options) do
    attributes = options |> Map.get(:attributes, %{}) |> normalize_attributes!(name)
    vectors = options |> Map.get(:vectors, []) |> normalize_vectors!(name, attributes)
    initial_course = Map.get(options, :initial_course)

    normalized =
      options
      |> Map.drop([:attributes, :vectors, :initial_course])
      |> Map.put(:attributes, attributes)
      |> Map.put(:vectors, vectors)

    if is_nil(initial_course) do
      normalized
    else
      Map.put(normalized, :initial_course, ActionCourse.validate_course!(initial_course, attributes))
    end
  end

  defp normalize_attributes!(attributes, actor) do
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

      validate_optional_rate!(Map.get(definition, :change_rate_base), "#{path}.change_rate_base",
        positive: true
      )

      validate_optional_rate!(Map.get(definition, :change_rate), "#{path}.change_rate")
      boundaries = normalize_boundaries!(Map.get(definition, :boundaries), "#{path}.boundaries")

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

      unless is_list(members) and members != [],
        do: fail!(path, "must contain a nonempty list of attributes")

      Enum.each(members, &validate_name!(&1, "#{path} member"))

      case Enum.find(members, fn member -> Enum.count(members, &(&1 == member)) > 1 end) do
        nil -> :ok
        duplicate -> fail!(path, "contains duplicate vector member #{inspect(duplicate)}")
      end

      Enum.each(members, fn member ->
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

      inputs = Map.get(options, :inputs)

      unless is_list(inputs) and inputs != [],
        do: fail!("#{path}.inputs", "must be a nonempty list of inputs")

      Enum.each(inputs, &validate_binding!(&1, actors, path))

      options =
        options |> Map.put(:enabled, enabled) |> Map.put(:resume_held_keys, resume_held_keys)

      Map.put(normalized, name, options)
    end)
  end

  defp validate_binding!({actor, type, name}, actors, path)
       when is_atom(actor) and type in @target_types and is_atom(name) do
    if actor == @reserved_actor,
      do: fail!("#{path}.inputs", "actor name is reserved: :__lush__")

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
  end

  defp validate_binding!({actor, type, _name}, _actors, path)
       when not is_atom(actor) or type not in @target_types,
       do:
         fail!("#{path}.inputs", "binding must use an atom actor and :attribute or :vector type")

  defp validate_binding!(_input, _actors, path),
    do:
      fail!(
        "#{path}.inputs",
        "each input must be {actor, :attribute | :vector, name} using atom names"
      )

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
