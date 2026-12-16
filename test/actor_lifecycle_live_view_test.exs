defmodule LushView.ActorLifecycleLiveViewTest.Endpoint do
  use Phoenix.Endpoint, otp_app: :lush_view
end

defmodule LushView.ActorLifecycleLiveViewTest.View do
  use Phoenix.LiveView
  import Phoenix.LiveView.Helpers, except: [sigil_L: 2], warn: false
  import LushView, only: [sigil_L: 2]

  def mount(_params, _session, socket) do
    socket =
      LushView.lush(socket,
        actors: [
          static: [attributes: %{x: %{value: 10}}],
          unrelated: [attributes: %{x: %{value: 20}}]
        ]
      )

    {:ok, assign(socket, :visible, false)}
  end

  def render(assigns) do
    ~L"""
    <div id="scene">
      <circle id="static" cx={@lush.static.x} />
      <circle id="unrelated" cx={@lush.unrelated.x} />
      <%= if @visible do %>
        <circle id="dynamic" cx={@lush["dynamic"].x} />
      <% end %>
    </div>
    """
  end

  def handle_event("create", %{"x" => x}, socket) do
    {:ok, socket} = LushView.create_actor(socket, "dynamic", attributes: %{x: %{value: x}})
    {:noreply, socket}
  end

  def handle_event("create_and_show", %{"x" => x}, socket) do
    {:ok, socket} = LushView.create_actor(socket, "dynamic", attributes: %{x: %{value: x}})
    {:noreply, assign(socket, :visible, true)}
  end

  def handle_event("destroy", _, socket) do
    {:ok, socket} = LushView.destroy_actor(socket, "dynamic")
    {:noreply, socket}
  end

  def handle_event("advance", _, socket) do
    {:noreply, LushView.ActorRuntime.advance(socket)}
  end

  def handle_event("visible", %{"value" => visible}, socket) do
    {:noreply, assign(socket, :visible, visible)}
  end
end

defmodule LushView.ActorLifecycleLiveViewTest.GuardedView do
  use Phoenix.LiveView
  import Phoenix.LiveView.Helpers, except: [sigil_L: 2], warn: false
  import LushView, only: [sigil_L: 2]

  defdelegate mount(params, session, socket), to: LushView.ActorLifecycleLiveViewTest.View
  defdelegate handle_event(event, params, socket), to: LushView.ActorLifecycleLiveViewTest.View

  def render(assigns) do
    ~L"""
    <div id="scene">
      <circle id="static" cx={@lush.static.x} />
      <circle id="unrelated" cx={@lush.unrelated.x} />
      <%= if @visible do %>
        <%= if Map.has_key?(@lush, "dynamic") do %>
          <circle id="dynamic" cx={@lush["dynamic"].x} />
        <% else %>
          <circle id="dynamic" cx="71" />
        <% end %>
      <% end %>
    </div>
    """
  end
end

defmodule LushView.ActorLifecycleLiveViewTest do
  use ExUnit.Case, async: false

  alias LushView.ActorLifecycleLiveViewTest.{Endpoint, GuardedView, View}
  alias Phoenix.LiveViewTest.Diff
  alias Phoenix.Socket.{Message, Reply}

  setup_all do
    previous = Application.get_env(:lush_view, Endpoint)

    Application.put_env(:lush_view, Endpoint,
      secret_key_base: String.duplicate("a", 64),
      live_view: [signing_salt: "lifecycle-test"],
      pubsub_server: LushView.ActorLifecycleLiveViewTest.PubSub,
      server: false
    )

    on_exit(fn ->
      if previous do
        Application.put_env(:lush_view, Endpoint, previous)
      else
        Application.delete_env(:lush_view, Endpoint)
      end
    end)

    :ok
  end

  setup do
    start_supervised!({Phoenix.PubSub, name: LushView.ActorLifecycleLiveViewTest.PubSub})
    start_supervised!(Endpoint)
    :ok
  end

  # Connect to the real LiveView channel and apply its actual incremental
  # render diffs, using the same merge routine as the LiveView test client.
  # This avoids an HTML parser dependency for tests that only inspect HTML.
  defp connect(view \\ View) do
    conn =
      Plug.Test.conn(:get, "/")
      |> Plug.Test.init_test_session(%{})
      |> Plug.Conn.put_private(:phoenix_endpoint, Endpoint)
      |> Phoenix.LiveView.Controller.live_render(view)

    html = conn.resp_body
    [_, id] = Regex.run(~r/id="([^"]+)"[^>]*data-phx-session=/, html)
    [_, session] = Regex.run(~r/data-phx-session="([^"]+)"/, html)
    [_, static] = Regex.run(~r/data-phx-static="([^"]*)"/, html)
    topic = "lv:" <> id
    ref = make_ref()

    socket = %Phoenix.Socket{
      transport_pid: self(),
      serializer: Phoenix.LiveViewTest.ClientProxy,
      channel: view,
      endpoint: Endpoint,
      private: %{connect_info: %{session: %{}}},
      topic: topic,
      join_ref: 0
    }

    {:ok, pid} = Phoenix.LiveView.Channel.start_link({Endpoint, {self(), ref}})
    Process.unlink(pid)
    on_exit(fn -> if Process.alive?(pid), do: GenServer.stop(pid, :normal) end)

    params = %{
      "session" => session,
      "static" => static,
      "params" => %{"_mounts" => 0},
      "url" => "http://www.example.com/"
    }

    send(pid, {Phoenix.Channel, params, {self(), ref}, socket})
    assert_receive {^ref, {:ok, %{rendered: rendered}}}, 5_000
    {pid, topic, Diff.merge_diff(%{}, rendered)}
  end

  defp event({pid, topic, rendered}, name, value) do
    ref = Integer.to_string(System.unique_integer([:positive]))

    send(pid, %Message{
      topic: topic,
      event: "event",
      ref: ref,
      payload: %{"type" => "click", "event" => name, "value" => value}
    })

    assert_receive %Reply{ref: ^ref, status: :ok, payload: payload}, 5_000
    diff = Map.get(payload, :diff, %{})

    if name in ["create", "destroy"] do
      # Push events may accompany lifecycle operations, but HTML must not.
      assert Map.drop(diff, [:e, :r]) == %{}
    end

    {pid, topic, Diff.merge_diff(rendered, diff)}
  end

  defp actor_assigns({pid, _topic, _rendered}), do: :sys.get_state(pid).socket.assigns.lush

  defp html({_pid, _topic, rendered}) do
    rendered |> Phoenix.LiveView.Diff.to_iodata() |> IO.iodata_to_binary()
  end

  defp circle(html, id) do
    [element] =
      Regex.scan(~r/<circle\b[^>]*>/, html)
      |> List.flatten()
      |> Enum.filter(&String.contains?(&1, ~s(id="#{id}")))

    element
  end

  defp composition_binding(element) do
    [_, encoded] = Regex.run(~r/data-lush-compositions="([^"]+)"/, element)
    encoded |> String.replace("&quot;", "\"") |> String.replace("&amp;", "&") |> JSON.decode!()
  end

  test "actor and HTML lifecycle stay independent across incremental patches" do
    client = connect()
    initial = html(client)
    assert circle(initial, "static") =~ ~s(cx="10")
    assert circle(initial, "unrelated") =~ ~s(cx="20")
    refute initial =~ ~s(id="dynamic")

    client = event(client, "create", %{"x" => 42})
    created = html(client)
    assert actor_assigns(client)["dynamic"].x == 42
    refute created =~ ~s(id="dynamic")
    assert circle(created, "static") == circle(initial, "static")
    assert circle(created, "unrelated") == circle(initial, "unrelated")

    client = event(client, "visible", %{"value" => true})
    visible = html(client)
    dynamic = circle(visible, "dynamic")
    assert dynamic =~ ~s(cx="42")
    old_serial = actor_assigns(client)["dynamic"].__lush__.serial
    old_binding = composition_binding(dynamic)

    assert %{
             "cx" => [
               %{"actor" => "dynamic", "attribute" => "x", "serial" => ^old_serial}
             ]
           } =
             old_binding

    client = event(client, "destroy", %{})
    destroyed = html(client)
    refute Map.has_key?(actor_assigns(client), "dynamic")
    assert circle(destroyed, "dynamic") == dynamic
    assert circle(destroyed, "static") == circle(initial, "static")
    assert circle(destroyed, "unrelated") == circle(initial, "unrelated")

    # Recreating an actor does not bind an already rendered element to its
    # replacement. The application must render the element again.
    client = event(client, "create", %{"x" => 99})
    assert actor_assigns(client)["dynamic"].x == 99
    assert circle(html(client), "dynamic") == dynamic

    client = event(client, "visible", %{"value" => false})
    hidden = html(client)
    refute hidden =~ ~s(id="dynamic")

    client = event(client, "visible", %{"value" => true})
    replacement = html(client)
    assert circle(replacement, "dynamic") =~ ~s(cx="99")
    new_serial = actor_assigns(client)["dynamic"].__lush__.serial
    refute new_serial == old_serial

    assert %{
             "cx" => [
               %{"actor" => "dynamic", "attribute" => "x", "serial" => ^new_serial}
             ]
           } =
             composition_binding(circle(replacement, "dynamic"))

    assert circle(replacement, "static") == circle(initial, "static")
    assert circle(replacement, "unrelated") == circle(initial, "unrelated")
  end

  test "an application can create an actor and show its element in the same event" do
    client = connect()
    client = event(client, "create_and_show", %{"x" => 71})

    assert actor_assigns(client)["dynamic"].x == 71
    assert circle(html(client), "dynamic") =~ ~s(cx="71")
    assert circle(html(client), "static") =~ ~s(cx="10")
    assert circle(html(client), "unrelated") =~ ~s(cx="20")
  end

  test "an unrelated actor update can render after a displayed actor is destroyed" do
    client = connect(GuardedView)
    client = event(client, "create_and_show", %{"x" => 71})
    dynamic = circle(html(client), "dynamic")
    client = event(client, "destroy", %{})
    assert circle(html(client), "dynamic") == dynamic

    # The application supplies a fallback for the still-visible element
    # when the actor no longer exists on a later LiveView render.
    client = event(client, "advance", %{})
    assert circle(html(client), "dynamic") =~ ~s(cx="71")
    refute circle(html(client), "dynamic") =~ "data-lush-compositions"
    assert circle(html(client), "static") =~ ~r/cx="10(?:\.0+)?"/
    assert circle(html(client), "unrelated") =~ ~r/cx="20(?:\.0+)?"/

    client = event(client, "visible", %{"value" => false})
    refute html(client) =~ ~s(id="dynamic")
  end
end
