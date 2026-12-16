defmodule LushView.BindingInference do
  @moduledoc false
  @metadata_key :__lush_bindings__

  # Descriptors retain executable AST so LiveView still evaluates values and
  # tracks their assign dependencies. Only direct paths and interpolations are
  # inferred; arbitrary computations remain ordinary LiveView values.
  def describe({:@, _, [{name, _, context}]} = expr) when is_atom(name) and is_atom(context),
    do: {:assign, name, expr}

  def describe({{:., _, [{{:., _, [{:@, _, [{root, _, context}]}, actor]}, _, []}, attribute]}, _, []} = expr)
      when is_atom(root) and is_atom(context) and is_atom(actor) and is_atom(attribute),
      do: {:actor_path, root, actor, attribute, expr}

  # Access.get keeps a dynamic actor ID as a string throughout the template.
  def describe({{:., _, [{{:., _, [Access, :get]}, _, [{:@, _, [{root, _, context}]}, actor]}, attribute]}, _, []} = expr)
      when is_atom(root) and is_atom(context) and is_atom(attribute),
      do: {:actor_path, root, actor, attribute, expr}

  def describe({{:., _, [Access, :get]}, _, [{:@, _, [{root, _, context}]}, actor]} = expr)
      when is_atom(root) and is_atom(context),
      do: {:actor_object, root, actor, expr}

  def describe({{:., _, [{:@, _, [{assign, _, context}]}, attribute]}, _, []} = expr)
      when is_atom(assign) and is_atom(context) and is_atom(attribute),
      do: {:component_actor_path, assign, attribute, expr}

  def describe({{:., _, [{:@, _, [{root, _, context}]}, actor]}, _, []} = expr)
      when is_atom(root) and is_atom(context) and is_atom(actor),
      do: {:actor_object, root, actor, expr}

  def describe({:<<>>, _, parts}) do
    parts = Enum.map(parts, fn
      literal when is_binary(literal) -> {:literal, literal}
      {:"::", _, [{{:., _, [Kernel, :to_string]}, _, [expr]}, {:binary, _, _}]} -> interpolation(expr)
      {:"::", _, [{{:., _, [{:__aliases__, _, [:Kernel]}, :to_string]}, _, [expr]}, {:binary, _, _}]} -> interpolation(expr)
      _ -> :unsupported
    end)
    if :unsupported in parts or not Enum.any?(parts, &potential_binding?/1), do: :unsupported, else: {:composition, parts}
  end
  def describe(_), do: :unsupported

  defp interpolation(expr) do
    case describe(expr) do
      :unsupported -> {:value, expr}
      descriptor -> descriptor
    end
  end
  defp potential_binding?({:assign, _, _}), do: true
  defp potential_binding?({:actor_path, _, _, _, _}), do: true
  defp potential_binding?({:composition, _}), do: true
  defp potential_binding?(_), do: false

  def collect_candidates(attrs, type) do
    Enum.flat_map(attrs, fn
      {:root, {:expr, source, meta}, _} when type == :tag ->
        case describe(Code.string_to_quoted!(source, line: meta.line, column: meta.column)) do
          :unsupported -> []
          descriptor -> [{:__spread__, descriptor}]
        end
      {name, {:expr, source, meta}, _} when is_binary(name) ->
        if eligible?(name, type) do
          case describe(Code.string_to_quoted!(source, line: meta.line, column: meta.column)) do
            :unsupported -> []
            descriptor -> [{if(type == :tag, do: name, else: String.to_atom(name)), descriptor}]
          end
        else
          []
        end
      _ -> []
    end)
  end

  defp eligible?(name, :tag),
    do: name != "id" and not String.starts_with?(name, [":", "phx-", "data-phx-", "data-lush-"])
  defp eligible?(name, _), do: name != "__lush_bindings__" and not String.starts_with?(name, ":")

  def descriptor_ast({:assign, name, expr}), do: quote(do: {:assign, unquote(name), unquote(expr)})
  def descriptor_ast({:actor_path, root, actor, attribute, expr}),
    do: quote(do: {:actor_path, unquote(root), unquote(actor), unquote(attribute), unquote(expr)})
  def descriptor_ast({:actor_object, root, actor, expr}),
    do: quote(do: {:actor_object, unquote(root), unquote(actor), unquote(expr)})
  def descriptor_ast({:component_actor_path, assign, attribute, expr}),
    do: quote(do: {:component_actor_path, unquote(assign), unquote(attribute), unquote(expr)})
  def descriptor_ast({:composition, parts}),
    do: quote(do: {:composition, unquote(Enum.map(parts, &descriptor_ast/1))})
  def descriptor_ast({:literal, value}), do: Macro.escape({:literal, value})
  def descriptor_ast({:value, expr}), do: quote(do: {:value, unquote(expr)})

  def resolve(_assigns, {:assign, :__spread__, value}) do
    case value do
      %{__lush__: %{name: actor, config: %{attributes: attributes}}} when is_map(attributes) ->
        {:actor_object, actor, attributes, value}
      _ -> [{:value, value}]
    end
  end

  def resolve(assigns, {:assign, name, value}) do
    inherited = Map.get(assigns, @metadata_key, %{})
    case Map.fetch(inherited, name) do
      {:ok, parts} -> parts
      :error ->
        case Map.get(assigns, :__lush__) do
          %{name: actor, config: %{attributes: attributes}} when is_map(attributes) ->
            if Map.has_key?(attributes, name), do: [actor_part(actor, name, Map.get(assigns, :__lush__))], else: [{:value, value}]
          _ -> [{:value, value}]
        end
    end
  end

  def resolve(assigns, {:actor_path, root, actor, attribute, value}) do
    metadata = with actors when is_map(actors) <- Map.get(assigns, root),
                    actor_assigns when is_map(actor_assigns) <- Map.get(actors, actor) do
      Map.get(actor_assigns, :__lush__)
    else _ -> nil end
    case metadata do
      %{name: actor_name, config: %{attributes: attributes}} when is_map(attributes) ->
        if Map.has_key?(attributes, attribute), do: [actor_part(actor_name, attribute, metadata)], else: [{:value, value}]
      _ -> [{:value, value}]
    end
  end
  def resolve(assigns, {:component_actor_path, assign, attribute, value}) do
    case value do
      %{__lush__: %{name: actor, config: %{attributes: attributes}}} when is_map(attributes) ->
        {:actor_object, actor, attributes, value}

      _ ->
        case Map.get(assigns, assign) do
          %{__lush__: %{name: actor, config: %{attributes: attributes}} = metadata} when is_map(attributes) ->
            if Map.has_key?(attributes, attribute), do: [actor_part(actor, attribute, metadata)], else: [{:value, value}]
          _ -> [{:value, value}]
        end
    end
  end
  def resolve(assigns, {:actor_object, root, actor, value}) do
    actor_assigns = get_in(assigns, [Access.key(root), Access.key(actor)])
    case actor_assigns do
      %{__lush__: %{name: actor_name, config: %{attributes: attributes}}} when is_map(attributes) ->
        {:actor_object, actor_name, attributes, actor_assigns}
      _ -> [{:value, value}]
    end
  end
  def resolve(assigns, {:composition, parts}), do: Enum.flat_map(parts, &resolve(assigns, &1))
  def resolve(_assigns, {:literal, value}), do: [{:literal, value}]
  def resolve(_assigns, {:value, value}), do: [{:value, value}]

  def component_bindings(assigns, candidates) do
    candidates
    |> Enum.flat_map(fn
      {:__spread__, desc} -> expand_spread(assigns, resolve(assigns, desc))
      {target, desc} -> [{target, resolve(assigns, desc)}]
    end)
    |> Enum.filter(fn {_target, parts} -> actor_bound?(parts) end)
    |> Map.new()
  end

  def clean_spread(_assigns, values) when is_map(values),
    do: Map.drop(values, [:__lush__, :__lush_bindings__, :__changed__])

  def clean_spread(_assigns, values), do: values

  defp expand_spread(_assigns, {:actor_object, actor, attributes, values}) do
    Enum.map(attributes, fn {attribute, _definition} ->
      {Atom.to_string(attribute), [actor_part(actor, attribute, Map.get(values, :__lush__))]}
    end)
  end
  defp expand_spread(_assigns, _other), do: []

  def dom_bindings(assigns, candidates) do
    compositions = component_bindings(assigns, candidates)
    if map_size(compositions) == 0 do
      %{}
    else
      encoded = Map.new(compositions, fn {target, parts} -> {target, Enum.map(parts, &encode_part/1)} end)
      %{"data-lush-compositions" => JSON.encode!(encoded)}
    end
  end

  defp actor_part(actor, attribute, %{generation: generation}) when generation > 1,
    do: {:actor, to_string(actor), attribute, generation}
  defp actor_part(actor, attribute, _metadata), do: {:actor, to_string(actor), attribute}

  defp actor_bound?(parts), do: Enum.any?(parts, &(match?({:actor, _, _}, &1) or match?({:actor, _, _, _}, &1)))
  defp encode_part({:actor, actor, attribute}), do: %{"actor" => to_string(actor), "attribute" => Atom.to_string(attribute)}
  defp encode_part({:actor, actor, attribute, generation}),
    do: %{"actor" => to_string(actor), "attribute" => Atom.to_string(attribute), "generation" => generation}
  defp encode_part({:literal, value}), do: value
  defp encode_part({:value, value}), do: %{"value" => to_string(value)}
end
