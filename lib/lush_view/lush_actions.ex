defmodule LushView.LushActions do
  @moduledoc """
  LiveView lifecycle hook for reserved `lush:action` client requests.

  A LiveView may implement `handle_lush_action/2` and return either
  `{:accept, reply_fields, socket}` or `{:reject, reason, socket}`. The
  callback receives validated intent and owns the action semantics. If the
  callback is absent, the configured default linear handler is used.
  """

  import Phoenix.Component, only: [assign: 3]
  import Phoenix.LiveView, only: [attach_hook: 4]

  @callback handle_lush_action(request :: map(), socket :: Phoenix.LiveView.Socket.t()) ::
              {:accept, reply_fields :: map(), Phoenix.LiveView.Socket.t()}
              | {:reject, reason :: atom() | String.t(), Phoenix.LiveView.Socket.t()}
  @optional_callbacks handle_lush_action: 2

  @max_id_length 128
  @max_target_length 128
  @max_abs_velocity 100_000

  @doc "Attach the reserved action event handler from a LiveView `on_mount`."
  def on_mount(:default, _params, _session, socket) do
    socket =
      attach_hook(socket, :lush_actions, :handle_event, fn
        "lush:action", params, socket ->
          handle_action(params, socket)

        "lush:clock_ping", _params, socket ->
          {:halt, %{server_time_ms: System.monotonic_time(:millisecond)}, socket}

        _event, _params, socket ->
          {:cont, socket}
      end)

    {:cont, socket}
  end

  @doc """
  Default server-authoritative linear action handler.

  Configure `:lush_action_targets` in the LiveView assigns as a map from
  permitted element IDs to `%{position: [x, y], velocity: [x, y]}`. The
  configured vector is canonical; client velocity is only intent. The handler
  stores the accepted state and owner in server assigns. A LiveView can replace
  this behavior by implementing `handle_lush_action/2`.
  """
  def default_handle_lush_action(
        %{id: id, action: :linear, target: target},
        socket
      ) do
    targets = Map.get(socket.assigns, :lush_action_targets, %{})

    case Map.get(targets, target) do
      %{position: position, velocity: velocity} ->
        with {:ok, position} <- validate_vector(position),
             {:ok, velocity} <- validate_vector(velocity) do
          timestamp = System.monotonic_time(:millisecond)

          action_state = %{
            id: id,
            action: :linear,
            target: target,
            position: position,
            velocity: velocity,
            timestamp: timestamp
          }

          states =
            Map.put(Map.get(socket.assigns, :lush_action_states, %{}), target, action_state)

          owners = Map.put(Map.get(socket.assigns, :lush_action_owners, %{}), target, id)

          socket =
            socket
            |> assign(:lush_action_states, states)
            |> assign(:lush_action_owners, owners)

          {:accept,
           %{target: target, position: position, velocity: velocity, timestamp: timestamp},
           socket}
        else
          _invalid_config -> {:reject, "invalid_target_config", socket}
        end

      _unconfigured_target ->
        {:reject, "target_unavailable", socket}
    end
  end

  def default_handle_lush_action(%{id: id, action: :stop, target: target}, socket) do
    states = Map.get(socket.assigns, :lush_action_states, %{})

    case Map.get(states, target) do
      %{position: position} = previous_state ->
        timestamp = System.monotonic_time(:millisecond)

        action_state = %{
          previous_state
          | id: id,
            action: :stop,
            velocity: [0, 0],
            timestamp: timestamp
        }

        owners = Map.delete(Map.get(socket.assigns, :lush_action_owners, %{}), target)
        states = Map.put(states, target, action_state)

        socket =
          socket
          |> assign(:lush_action_states, states)
          |> assign(:lush_action_owners, owners)

        {:accept, %{target: target, position: position, velocity: [0, 0], timestamp: timestamp},
         socket}

      _no_active_action ->
        {:reject, "action_not_active", socket}
    end
  end

  def default_handle_lush_action(_request, socket),
    do: {:reject, "unsupported_action", socket}

  defp handle_action(params, socket) do
    request_id = if is_map(params), do: params["id"], else: nil

    case validate_request(params) do
      {:ok, request} ->
        dispatch(request, socket)

      {:error, reason} ->
        rejection(valid_id(request_id), reason, socket)
    end
  end

  defp dispatch(request, socket) do
    view = socket.view

    result =
      if function_exported?(view, :handle_lush_action, 2) do
        apply(view, :handle_lush_action, [request, socket])
      else
        default_handle_lush_action(request, socket)
      end

    case result do
      {:accept, reply_fields, %Phoenix.LiveView.Socket{} = socket} when is_map(reply_fields) ->
        reply = Map.merge(reply_fields, %{id: request.id, accepted: true})
        {:halt, reply, socket}

      {:reject, reason, %Phoenix.LiveView.Socket{} = socket} ->
        rejection(request.id, safe_reason(reason), socket)

      _other ->
        {:halt, rejection(request.id, "invalid_action_response", socket)}
    end
  rescue
    _error -> rejection(request.id, "action_error", socket)
  end

  defp validate_request(%{
         "id" => id,
         "action" => "linear",
         "target" => target,
         "velocity" => velocity
       }) do
    with {:ok, id} <- validate_id(id),
         {:ok, target} <- validate_target(target),
         {:ok, velocity} <- validate_vector(velocity) do
      {:ok, %{id: id, action: :linear, target: target, requested_velocity: velocity}}
    end
  end

  defp validate_request(%{"id" => id, "action" => "stop", "target" => target}) do
    with {:ok, id} <- validate_id(id),
         {:ok, target} <- validate_target(target) do
      {:ok, %{id: id, action: :stop, target: target}}
    end
  end

  defp validate_request(%{"action" => action}) when action != "linear",
    do: {:error, "unsupported_action"}

  defp validate_request(_params), do: {:error, "invalid_request"}

  defp validate_id(id)
       when is_binary(id) and byte_size(id) > 0 and byte_size(id) <= @max_id_length,
       do: {:ok, id}

  defp validate_id(_id), do: {:error, "invalid_id"}

  defp valid_id(id) do
    case validate_id(id) do
      {:ok, id} -> id
      _ -> nil
    end
  end

  defp validate_target(target)
       when is_binary(target) and byte_size(target) > 0 and
              byte_size(target) <= @max_target_length,
       do: {:ok, target}

  defp validate_target(_target), do: {:error, "invalid_target"}

  defp validate_vector([x, y]) do
    if valid_number?(x) and valid_number?(y) and abs(x) <= @max_abs_velocity and
         abs(y) <= @max_abs_velocity do
      {:ok, [x, y]}
    else
      {:error, "invalid_velocity"}
    end
  end

  defp validate_vector(_velocity), do: {:error, "invalid_velocity"}

  defp rejection(id, reason, socket),
    do: {:halt, %{id: id, accepted: false, reason: reason}, socket}

  defp safe_reason(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp safe_reason(reason) when is_binary(reason) and byte_size(reason) <= 64, do: reason
  defp safe_reason(_reason), do: "rejected"

  defp valid_number?(number) when is_integer(number), do: true

  defp valid_number?(number) when is_float(number),
    do: number == number and abs(number) <= @max_abs_velocity

  defp valid_number?(_number), do: false
end
