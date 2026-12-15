defmodule LushView.Template do
  @moduledoc false

  alias Phoenix.LiveView.TagEngine.{Compiler, Parser}
  alias Phoenix.LiveView.HTMLEngine

  def compile(source, meta, caller) do
    options = [
      engine: Phoenix.LiveView.Engine,
      tag_handler: HTMLEngine,
      caller: caller,
      file: caller.file,
      line: caller.line + 1,
      indentation: meta[:indentation] || 0,
      source: source,
      trim: true,
      trim_eex: false,
      strip_eex_comments: true
    ]

    parsed = Parser.parse!(source, options)
    parsed = %{parsed | nodes: transform_nodes(parsed.nodes)}
    Compiler.compile(parsed, options)
  end

  defp transform_nodes(nodes), do: Enum.map(nodes, &transform_node/1)

  defp transform_node({:block, type, name, attrs, children, meta, close_meta}) do
    {:block, type, name, transform_attributes(type, attrs, meta),
     transform_nodes(children), meta, close_meta}
  end

  defp transform_node({:self_close, type, name, attrs, meta}) do
    {:self_close, type, name, transform_attributes(type, attrs, meta), meta}
  end

  defp transform_node({:eex_block, expression, clauses, meta}) do
    clauses = Enum.map(clauses, fn {nodes, expr, clause_meta} ->
      {transform_nodes(nodes), expr, clause_meta}
    end)
    {:eex_block, expression, clauses, meta}
  end

  defp transform_node(node), do: node

  defp transform_attributes(type, attrs, meta)
       when type == :tag or type in [:local_component, :remote_component, :slot] do
    candidates = LushView.BindingInference.collect_candidates(attrs, type)
    candidates =
      if type == :tag and has_explicit_compositions?(attrs), do: [], else: candidates
    attrs =
      if Enum.any?(candidates, fn {target, _} -> target == :__spread__ end),
        do: sanitize_spreads(attrs),
        else: attrs
    if candidates == [], do: attrs, else: attrs ++ [binding_attribute(type, candidates, meta)]
  end

  defp transform_attributes(_type, attrs, _meta), do: attrs

  defp binding_attribute(:tag, candidates, meta) do
    expr = quote do
      LushView.BindingInference.dom_bindings(var!(assigns), unquote(candidates_ast(candidates)))
    end
    root_attribute(expr, meta)
  end

  defp binding_attribute(:slot, candidates, meta), do: component_binding_attribute(candidates, meta)

  defp binding_attribute(_component, candidates, meta) do
    component_binding_attribute(candidates, meta)
  end

  defp component_binding_attribute(candidates, meta) do
    expr = quote do
      %{__lush_bindings__: LushView.BindingInference.component_bindings(var!(assigns), unquote(candidates_ast(candidates)))}
    end
    root_attribute(expr, meta)
  end

  defp has_explicit_compositions?(attrs),
    do: Enum.any?(attrs, fn {name, _, _} -> name == "data-lush-compositions" end)

  defp sanitize_spreads(attrs) do
    Enum.map(attrs, fn
      {:root, {:expr, source, meta}, attr_meta} ->
        expression = Code.string_to_quoted!(source, line: meta.line, column: meta.column)
        sanitized = quote do: LushView.BindingInference.clean_spread(var!(assigns), unquote(expression))
        {:root, {:expr, Macro.to_string(sanitized), meta}, attr_meta}
      attr -> attr
    end)
  end

  defp root_attribute(expr, meta) do
    m = %{line: meta.line, column: meta.column}
    {:root, {:expr, Macro.to_string(expr), m}, m}
  end

  defp candidates_ast(candidates) do
    {:%{}, [], Enum.map(candidates, fn {target, descriptor} ->
      {target, LushView.BindingInference.descriptor_ast(descriptor)}
    end)}
  end
end
