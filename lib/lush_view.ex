defmodule LushView do
  @moduledoc """
  Reusable pixel vector math and LiveView action handling.

  See `LushView.MotionVector` for deterministic pixel motion helpers and
  `LushView.LushActions` for the reserved LiveView action lifecycle hook.
  """

  import Phoenix.Component, only: [assign: 3]

  alias LushView.Actor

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
          nil -> :ok
          attribute ->
            raise ArgumentError,
                  "#{inspect(assign_name)}.#{actor_name}.#{attribute} already exists; refusing to overwrite actor value"
        end

        previous_metadata = Map.get(existing_actor, :__lush__, %{})

        unless is_map(previous_metadata) do
          raise ArgumentError, "#{inspect(assign_name)}.#{actor_name}.__lush__ must be a map"
        end

        metadata = %{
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
