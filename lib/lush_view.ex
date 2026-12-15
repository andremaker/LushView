defmodule LushView do
  @moduledoc """
  Actor values, action courses, controls, and LiveView integration.

  Use `LushView.ActorRuntime` as the LiveView lifecycle hook for actor samples,
  control inputs, and server ticks.
  """

  import Phoenix.Component, only: [assign: 3]

  @doc "Compiles HEEx with automatic actor binding inference."
  defmacro sigil_L({:<<>>, meta, [source]}, []) when is_binary(source) do
    LushView.Template.compile(source, meta, __CALLER__)
  end


  alias LushView.Actor
  alias LushView.ActorRuntime

  @doc "Validates and publishes actor values in a configurable LiveView assign."
  def lush(socket, options), do: lush(socket, options, [])

  @doc "Validates and publishes actor values; `:assign` defaults to `:lush`."
  def lush(%Phoenix.LiveView.Socket{} = socket, options, opts) when is_list(opts) do
    unless Keyword.keyword?(opts),
      do: raise(ArgumentError, "lush options must be a keyword list")

    reject_duplicate_lush_options!(opts)

    unknown_option = Enum.find(Keyword.keys(opts), &(&1 != :assign))

    if unknown_option,
      do: raise(ArgumentError, "unknown lush option #{inspect(unknown_option)}")

    assign_name = Keyword.get(opts, :assign, :lush)

    unless is_atom(assign_name) and not is_nil(assign_name) do
      raise ArgumentError, "lush assign name must be a non-nil atom"
    end

    config = Actor.validate!(options)
    current = Map.get(socket.assigns, assign_name, %{})

    unless is_map(current),
      do: raise(ArgumentError, "#{inspect(assign_name)} assign must be a map")

    additions =
      Map.new(config.actors, fn {actor_name, actor_config} ->
        existing_actor = Map.get(current, actor_name, %{})

        unless is_map(existing_actor),
          do: raise(ArgumentError, "#{inspect(assign_name)}.#{actor_name} must be a map")

        values =
          Map.new(actor_config.attributes, fn {attribute, definition} ->
            {attribute, definition.value}
          end)

        case Enum.find(Map.keys(values), &Map.has_key?(existing_actor, &1)) do
          nil ->
            :ok

          attribute ->
            raise ArgumentError,
                  "#{inspect(assign_name)}.#{actor_name}.#{attribute} already exists; refusing to overwrite actor value"
        end

        previous_metadata = Map.get(existing_actor, :__lush__, %{})

        unless is_map(previous_metadata) do
          raise ArgumentError, "#{inspect(assign_name)}.#{actor_name}.__lush__ must be a map"
        end

        metadata = %{
          name: actor_name,
          config: actor_config,
          controls: controls_for_actor(config.controls, actor_name)
        }

        actor_values = Map.merge(existing_actor, values)

        actor_values =
          Map.put(actor_values, :__lush__, Map.merge(previous_metadata, metadata))

        {actor_name, actor_values}
      end)

    socket = assign(socket, assign_name, Map.merge(current, additions))
    LushView.ActorRuntime.initialize(socket, config, assign_name)
  end

  def lush(_socket, _options, _opts),
    do: raise(ArgumentError, "lush expects a LiveView socket and keyword configuration")

  @doc "Replaces an actor's action course, starting from its current logical values."
  def set_action_course(socket, actor_name, definition),
    do: ActorRuntime.set_action_course(socket, actor_name, definition)

  @doc "Replaces an actor's action course at an explicit monotonic timestamp in milliseconds."
  def set_action_course(socket, actor_name, definition, now_ms),
    do: ActorRuntime.set_action_course(socket, actor_name, definition, now_ms)

  @doc "Builds a single action from exactly two factor keywords."
  def action(attribute, factors, options \\ []),
    do: LushView.ActionCourse.action(attribute, factors, options)

  @doc "Builds a step containing concurrent action descriptors."
  def step(actions, options \\ []),
    do: LushView.ActionCourse.step(actions, options)

  @doc "Returns global DOM attributes that bind component attributes to a named actor."
  def actor_bindings(assigns, mapping \\ nil)

  def actor_bindings(assigns, mapping) when is_map(assigns) do
    metadata = Map.get(assigns, :__lush__)

    unless is_map(metadata) and is_atom(Map.get(metadata, :name)) and
             not is_nil(Map.get(metadata, :name)) and
             is_map(Map.get(metadata, :config)) do
      raise ArgumentError,
            "actor_bindings expects component assigns spread from LushView.lush/2"
    end

    actor_attributes = Map.get(metadata.config, :attributes, %{})

    mapping =
      case mapping do
        nil ->
          Map.new(Map.keys(actor_attributes), &{&1, Atom.to_string(&1)})

        map when is_map(map) ->
          map

        _ ->
          raise ArgumentError,
                "actor binding mapping must be a map from actor attributes to DOM attributes"
      end

    normalized_mapping =
      Enum.map(mapping, fn {actor_attribute, dom_attribute} ->
        actor_attribute = normalize_actor_attribute!(actor_attribute, actor_attributes)
        {actor_attribute, normalize_binding!(dom_attribute)}
      end)

    actor_attribute_names = Enum.map(normalized_mapping, &elem(&1, 0))

    if length(actor_attribute_names) != MapSet.size(MapSet.new(actor_attribute_names)) do
      raise ArgumentError, "actor binding mapping contains duplicate actor attributes"
    end

    bindings =
      Map.new(normalized_mapping, fn {actor_attribute, dom_attribute} ->
        {Atom.to_string(actor_attribute), dom_attribute}
      end)

    if map_size(bindings) == 0 do
      raise ArgumentError, "actor binding mapping must include at least one attribute"
    end

    binding_targets = Map.values(bindings) |> Enum.map(&binding_target/1)

    if length(binding_targets) != MapSet.size(MapSet.new(binding_targets)) do
      raise ArgumentError, "actor binding DOM attributes must be unique"
    end

    %{
      "data-lush-actor" => Atom.to_string(metadata.name),
      "data-lush-bindings" => JSON.encode!(bindings)
    }
  end

  def actor_bindings(_assigns, _mapping),
    do: raise(ArgumentError, "actor_bindings expects component assigns as a map")

  @doc """
  Builds metadata for complete DOM attributes composed from literals, actor
  attributes, and values rendered by LiveView.

  Parts are strings, `{:actor, attribute}`, `{:actor, actor_name, attribute}`,
  or `{:value, value}`. The actor name in the two-element form is the actor
  supplied by `assigns`.
  """
  def composed_bindings(assigns, compositions) when is_map(assigns) and is_map(compositions) do
    metadata = Map.get(assigns, :__lush__)

    unless is_map(metadata) and is_atom(Map.get(metadata, :name)) and
             is_map(Map.get(metadata, :config)) do
      raise ArgumentError, "composed_bindings expects component assigns from LushView.lush/2"
    end

    base_actor = Atom.to_string(metadata.name)
    attributes = Map.get(metadata.config, :attributes, %{})

    if map_size(compositions) == 0 do
      raise ArgumentError, "composed bindings must include at least one target attribute"
    end

    normalized_entries =
      Enum.map(compositions, fn {target, parts} ->
        target = normalize_dom_attribute!(target)

        unless is_list(parts) and parts != [] do
          raise ArgumentError, "composition for #{target} must be a nonempty list"
        end

        normalized_parts = Enum.map(parts, &normalize_composition_part!(&1, base_actor, attributes))

        unless Enum.any?(normalized_parts, &(is_map(&1) and Map.has_key?(&1, "actor"))) do
          raise ArgumentError, "composition for #{target} must reference at least one actor attribute"
        end

        {target, normalized_parts}
      end)

    targets = Enum.map(normalized_entries, &elem(&1, 0))

    if length(targets) != MapSet.size(MapSet.new(targets)) do
      raise ArgumentError, "composed DOM attributes must be unique"
    end

    normalized = Map.new(normalized_entries)

    %{
      "data-lush-actor" => base_actor,
      "data-lush-compositions" => JSON.encode!(normalized)
    }
  end

  def composed_bindings(_assigns, _compositions),
    do: raise(ArgumentError, "composed_bindings expects component assigns and a composition map")

  defp normalize_composition_part!(part, _base_actor, _attributes) when is_binary(part),
    do: part

  defp normalize_composition_part!({:actor, attribute}, base_actor, attributes) do
    attribute = normalize_actor_attribute!(attribute, attributes)
    %{"actor" => base_actor, "attribute" => Atom.to_string(attribute)}
  end

  defp normalize_composition_part!({:actor, actor, attribute}, _base_actor, _attributes)
       when is_atom(actor) and not is_nil(actor) and (is_atom(attribute) or is_binary(attribute)) do
    %{
      "actor" => Atom.to_string(actor),
      "attribute" => if(is_atom(attribute), do: Atom.to_string(attribute), else: attribute)
    }
  end

  defp normalize_composition_part!({:value, value}, _base_actor, _attributes)
       when is_binary(value) or is_number(value) or is_boolean(value),
       do: %{"value" => value}

  defp normalize_composition_part!(part, _base_actor, _attributes),
    do: raise(ArgumentError, "invalid composed attribute part #{inspect(part)}")

  defp normalize_actor_attribute!(attribute, attributes) when is_atom(attribute) do
    if Map.has_key?(attributes, attribute),
      do: attribute,
      else: raise(ArgumentError, "unknown actor binding attribute #{inspect(attribute)}")
  end

  defp normalize_actor_attribute!(attribute, attributes) when is_binary(attribute) do
    case Enum.find(Map.keys(attributes), &(Atom.to_string(&1) == attribute)) do
      nil -> raise ArgumentError, "unknown actor binding attribute #{inspect(attribute)}"
      atom -> atom
    end
  end

  defp normalize_actor_attribute!(attribute, _attributes),
    do:
      raise(
        ArgumentError,
        "actor binding attribute must be an atom or string, got #{inspect(attribute)}"
      )

  defp normalize_dom_attribute!(attribute) when is_atom(attribute),
    do: Atom.to_string(attribute)

  defp normalize_dom_attribute!(attribute)
       when is_binary(attribute) and byte_size(attribute) > 0 do
    if Regex.match?(~r/[\s"'<>]/, attribute) do
      raise ArgumentError, "invalid DOM attribute name #{inspect(attribute)}"
    end

    attribute
  end

  defp normalize_dom_attribute!(attribute),
    do:
      raise(
        ArgumentError,
        "DOM attribute name must be a nonempty atom or string, got #{inspect(attribute)}"
      )

  defp normalize_binding!(%{component: component, axis: axis})
       when component in ["position", "rotation", "scale"] and axis in [:x, :y, :z],
       do: %{component: component, axis: Atom.to_string(axis)}

  defp normalize_binding!(%{"component" => component, "axis" => axis})
       when component in ["position", "rotation", "scale"] and axis in ["x", "y", "z"],
       do: %{component: component, axis: axis}

  defp normalize_binding!(attribute), do: normalize_dom_attribute!(attribute)

  defp binding_target(%{"component" => component, "axis" => axis}),
    do: {:component, component, axis}

  defp binding_target(attribute), do: {:attribute, attribute}

  defp controls_for_actor(controls, actor_name) do
    Enum.filter(controls, fn {_name, control} ->
      Enum.any?(control.inputs, fn {actor, _type, _target} -> actor == actor_name end)
    end)
    |> Map.new()
  end

  defp reject_duplicate_lush_options!(options) do
    keys = Keyword.keys(options)

    case Enum.find(keys, fn key -> Enum.count(keys, &(&1 == key)) > 1 end) do
      nil -> :ok
      duplicate -> raise ArgumentError, "duplicate lush option #{inspect(duplicate)}"
    end
  end
end
