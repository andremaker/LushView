defmodule LushView.ActorTest do
  use ExUnit.Case, async: true

  alias LushView.Actor

  test "LushView.lush publishes flat values and actor-scoped metadata" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}, lush: %{existing_target: %{position: [4, 5]}}}
    }

    socket =
      LushView.lush(socket,
        actors: [
          circle: [
            attributes: %{x: %{value: 100, change_rate_base: 180}, opacity: %{value: 0.8}},
            vectors: [direction: [:x]],
            reconciliation: :client_responsive
          ]
        ],
        controls: [
          direction_keys: [type: :keyboard, inputs: [{:circle, :vector, :direction}]]
        ]
      )

    circle = socket.assigns.lush.circle
    assert circle.x == 100
    assert circle.opacity == 0.8
    assert circle.__lush__.config.attributes.x.change_rate_base == 180
    assert circle.__lush__.config.vectors.direction == [:x]
    assert circle.__lush__.config.reconciliation == :client_responsive
    assert circle.__lush__.controls.direction_keys.type == :keyboard
    assert socket.assigns.lush.existing_target.position == [4, 5]
  end

  test "LushView.lush supports a custom assign and preserves unrelated actor fields" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{
        __changed__: %{},
        scene: %{
          other_actor: %{name: "other"},
          circle: %{label: "Hero", __lush__: %{runtime: :kept}}
        }
      }
    }

    socket =
      LushView.lush(
        socket,
        [actors: [circle: [attributes: %{x: %{value: 12}}]]],
        assign: :scene
      )

    assert socket.assigns.scene.circle.label == "Hero"
    assert socket.assigns.scene.circle.x == 12
    assert socket.assigns.scene.circle.__lush__.runtime == :kept
    assert socket.assigns.scene.other_actor.name == "other"
    refute Map.has_key?(socket.assigns, :lush)
  end

  test "LushView.lush rejects attribute collisions without changing the socket" do
    socket = %Phoenix.LiveView.Socket{
      assigns: %{__changed__: %{}, lush: %{circle: %{x: 3}}}
    }

    assert_raise ArgumentError, ~r/circle.*x.*already exists/, fn ->
      LushView.lush(socket, actors: [circle: [attributes: %{x: %{value: 12}}]])
    end

    assert socket.assigns.lush.circle.x == 3
  end

  test "normalizes actors, attributes, vectors and controls without discarding options" do
    config =
      Actor.validate!(
        actors: [
          circle: [
            attributes: %{
              x: %{value: 100, change_rate_base: 180, boundaries: 40..360},
              y: %{value: 80, change_rate_base: 120, boundaries: [40, 260]},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            vectors: [direction: [:x, :y]],
            reconciliation: :client_responsive,
            initial_course: %{
              id: "patrol",
              steps: [
                LushView.action(:x, add: 10, milliseconds: 100),
                LushView.action(:x, add: -10, milliseconds: 100)
              ],
              repeat: true
            },
            application_option: :keep
          ]
        ],
        controls: [
          direction_keys: [
            type: :keyboard,
            inputs: [{:circle, :vector, :direction}],
            enabled: false,
            application_option: :keep
          ]
        ]
      )

    assert config.actors.circle.attributes.x == %{
             value: 100,
             change_rate_base: 180,
             boundaries: {40, 360}
           }

    assert config.actors.circle.attributes.y.boundaries == {40, 260}
    assert config.actors.circle.attributes.opacity.boundaries == {0.0, 1.0}
    assert config.actors.circle.vectors == %{direction: [:x, :y]}
    assert config.actors.circle.reconciliation == :client_responsive

    assert config.actors.circle.initial_course.id == "patrol"
    assert length(config.actors.circle.initial_course.steps) == 2

    assert config.actors.circle.application_option == :keep
    assert config.controls.direction_keys.inputs == [{:circle, :vector, :direction}]
    assert config.controls.direction_keys.enabled == false
    assert config.controls.direction_keys.resume_held_keys
    assert config.controls.direction_keys.application_option == :keep
  end

  test "attribute and vector names use separate namespaces" do
    config =
      Actor.validate!(
        actors: [
          circle: [
            attributes: %{direction: %{value: 0, change_rate_base: 1}},
            vectors: [direction: [:direction]]
          ]
        ],
        controls: [
          move: [
            type: :keyboard,
            inputs: [
              {:circle, :attribute, :direction},
              {:circle, :vector, :direction}
            ]
          ]
        ]
      )

    assert config.controls.move.inputs == [
             {:circle, :attribute, :direction},
             {:circle, :vector, :direction}
           ]
  end

  test "explicit attribute maps require numeric values and reject shorthand" do
    assert_raise ArgumentError,
                 "actors.circle.attributes.x: must be an explicit map containing :value",
                 fn ->
                   Actor.validate!(actors: [circle: [attributes: %{x: 100}]])
                 end

    assert_raise ArgumentError, "actors.circle.attributes.x.value: must be a finite number", fn ->
      Actor.validate!(actors: [circle: [attributes: %{x: %{value: "100"}}]])
    end
  end

  test "vectors must be nonempty, unique, known atom attributes with base change rates" do
    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: must contain a nonempty list of attributes",
                 fn ->
                   Actor.validate!(actors: [circle: [vectors: [direction: []]]])
                 end

    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: contains duplicate vector member :x",
                 fn ->
                   Actor.validate!(
                     actors: [
                       circle: [
                         attributes: %{x: %{value: 0, change_rate_base: 10}},
                         vectors: [direction: [:x, :x]]
                       ]
                     ]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.attributes.x.change_rate_base: is required and must be a positive finite number for vector members",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{x: %{value: 0}}, vectors: [direction: [:x]]]]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: references unknown attribute :z",
                 fn ->
                   Actor.validate!(actors: [circle: [vectors: [direction: [:z]]]])
                 end
  end

  test "rejects reserved names, nonatom names, duplicates and unknown control bindings" do
    assert_raise ArgumentError, "actor name: name is reserved: :__lush__", fn ->
      Actor.validate!(actors: [__lush__: [attributes: %{}]])
    end

    assert_raise ArgumentError, "actor name: must be an atom", fn ->
      Actor.validate!(actors: [{"circle", [attributes: %{x: %{value: 1}}]}])
    end

    assert_raise ArgumentError, "actors: contains duplicate actor name :circle", fn ->
      Actor.validate!(actors: [circle: [attributes: %{}], circle: [attributes: %{}]])
    end

    assert_raise ArgumentError,
                 "controls.direction_keys.inputs: references unknown vector :direction on actor :circle",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{x: %{value: 0}}]],
                     controls: [
                       direction_keys: [
                         type: :keyboard,
                         inputs: [{:circle, :vector, :direction}]
                       ]
                     ]
                   )
                 end
  end

  test "control availability and held-key resume options must be booleans" do
    base = [
      actors: [
        circle: [attributes: %{x: %{value: 0, change_rate_base: 10}}, vectors: [direction: [:x]]]
      ]
    ]

    assert_raise ArgumentError, ~r/controls.move.enabled.*boolean/, fn ->
      Actor.validate!(
        Keyword.put(base, :controls,
          move: [type: :keyboard, enabled: :sometimes, inputs: [{:circle, :vector, :direction}]]
        )
      )
    end

    assert_raise ArgumentError, ~r/controls.move.resume_held_keys.*boolean/, fn ->
      Actor.validate!(
        Keyword.put(base, :controls,
          move: [
            type: :keyboard,
            resume_held_keys: :immediate,
            inputs: [{:circle, :vector, :direction}]
          ]
        )
      )
    end

    config =
      Actor.validate!(
        Keyword.put(base, :controls,
          move: [type: :keyboard, inputs: [{:circle, :vector, :direction}]]
        )
      )

    assert config.controls.move.enabled
    assert config.controls.move.resume_held_keys
  end

  test "validates numeric boundaries and ascending integer ranges" do
    assert_raise ArgumentError,
                 "actors.circle.attributes.x.boundaries: minimum must not exceed maximum",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{x: %{value: 0, boundaries: {10, 0}}}]]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.attributes.x.boundaries: must be an ascending integer range or numeric endpoint pair",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{x: %{value: 0, boundaries: 10..0//-1}}]]
                   )
                 end
  end

  test "initial action courses must target declared attributes but need not close when repeating" do
    attributes = %{x: %{value: 0, boundaries: {0, 10}}}

    assert_raise ArgumentError,
                 "action references unknown attribute :z",
                 fn ->
                   Actor.validate!(
                     actors: [
                       circle: [
                         attributes: attributes,
                         initial_course: %{
                           id: "bad",
                           steps: [LushView.action(:z, add: 1, milliseconds: 100)]
                         }
                       ]
                     ]
                   )
                 end

    assert Actor.validate!(
             actors: [
               circle: [
                 attributes: attributes,
                 initial_course: %{
                   id: "open",
                   steps: [LushView.action(:x, target: 10, milliseconds: 100)]
                 }
               ]
             ]
           ).actors.circle.initial_course.repeat
  end
end
