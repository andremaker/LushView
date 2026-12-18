defmodule LushView.ActorTest do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, base_rate: 1, milliseconds: 1]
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
            attributes: %{
              x: %{value: 100, change_rate_base: 180},
              y: %{value: 100, change_rate_base: 180},
              opacity: %{value: 0.8}
            },
            vectors: [direction: {:x, :y}],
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
    assert circle.__lush__.config.vectors.direction == {:x, :y}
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
            vectors: [direction: {:x, :y}],
            reconciliation: :client_responsive,
            initial_course: %{
              id: "patrol",
              steps: [
                LushView.Actor.attr_move(:x, add(10), milliseconds(100)),
                LushView.Actor.attr_move(:x, add(-10), milliseconds(100))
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

    assert config.actors["circle"].attributes.x == %{
             value: 100,
             change_rate_base: 180,
             boundaries: {40, 360}
           }

    assert config.actors["circle"].attributes.y.boundaries == {40, 260}
    assert config.actors["circle"].attributes.opacity.boundaries == {0.0, 1.0}
    assert config.actors["circle"].vectors == %{direction: {:x, :y}}
    assert config.actors["circle"].reconciliation == :client_responsive

    assert config.actors["circle"].initial_course.id == "patrol"
    assert length(config.actors["circle"].initial_course.steps) == 2

    assert config.actors["circle"].application_option == :keep
    assert config.controls.direction_keys.inputs == [{"circle", :vector, :direction}]
    assert config.controls.direction_keys.enabled == false
    assert config.controls.direction_keys.resume_held_keys
    assert config.controls.direction_keys.button_set == :arrows
    assert config.controls.direction_keys.application_option == :keep
  end

  test "keyboard controls accept named button sets and scalar or vector amount bindings" do
    input = [{:circle, :vector, :direction}]

    config =
      Actor.validate!(
        actors: [
          circle: [
            attributes: %{
              x: %{value: 0, change_rate_base: 1},
              y: %{value: 0, change_rate_base: 1},
              opacity: %{value: 1}
            },
            vectors: [direction: {:x, :y}]
          ]
        ],
        controls: [
          arrows: [type: :keyboard, inputs: input],
          wasd: [type: :keyboard, button_set: :wasd, inputs: input],
          custom: [
            type: :keyboard,
            button_set: [
              {"KeyI", :x, 0.5},
              {:k, :y, -0.25},
              {{:mouse_button, :left}, :x, 0.25}
            ],
            inputs: input
          ],
          scalar: [
            type: :keyboard,
            button_set: [{{:mouse_button, :right}, -0.75}],
            inputs: [{:circle, :attribute, :opacity}]
          ]
        ]
      )

    assert config.controls.arrows.button_set == :arrows
    assert config.controls.wasd.button_set == :wasd

    assert config.controls.custom.button_set == [
             {"KeyI", :x, 0.5},
             {"k", :y, -0.25},
             {{:mouse_button, :left}, :x, 0.25}
           ]

    assert config.controls.scalar.button_set == [{{:mouse_button, :right}, -0.75}]
  end

  test "implicit arrows default only for one two-dimensional vector input" do
    config =
      Actor.validate!(
        actors: [
          circle: [
            attributes: %{
              x: %{value: 0, change_rate_base: 1},
              y: %{value: 0, change_rate_base: 1},
              opacity: %{value: 1}
            },
            vectors: [horizontal: {:x}, position: {:x, :y}, velocity: {:x, :y}]
          ]
        ],
        controls: [
          scalar: [type: :keyboard, inputs: [{:circle, :attribute, :opacity}]],
          one_dimensional: [type: :keyboard, inputs: [{:circle, :vector, :horizontal}]],
          unique_two_dimensional: [type: :keyboard, inputs: [{:circle, :vector, :position}]],
          ambiguous_two_dimensional: [
            type: :keyboard,
            inputs: [{:circle, :vector, :position}, {:circle, :vector, :velocity}]
          ]
        ]
      )

    assert config.controls.scalar.button_set == nil
    assert config.controls.one_dimensional.button_set == nil
    assert config.controls.unique_two_dimensional.button_set == :arrows
    assert config.controls.ambiguous_two_dimensional.button_set == nil

    assert_raise ArgumentError,
                 "controls.scalar.button_set: :arrows requires one declared two-dimension vector input",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{opacity: %{value: 1}}]],
                     controls: [
                       scalar: [
                         type: :keyboard,
                         button_set: :arrows,
                         inputs: [{:circle, :attribute, :opacity}]
                       ]
                     ]
                   )
                 end
  end

  test "keyboard controls reject invalid, ambiguous, and out of range button mappings" do
    base = [
      actors: [
        circle: [
          attributes: %{x: %{value: 0, change_rate_base: 1}, y: %{value: 0, change_rate_base: 1}},
          vectors: [direction: {:x, :y}, velocity: {:x, :y}]
        ]
      ],
      controls: [
        move: [
          type: :keyboard,
          inputs: [{:circle, :vector, :direction}, {:circle, :vector, :velocity}]
        ]
      ]
    ]

    for {button_set, message} <- [
          {:unknown,
           "controls.move.button_set: must be :arrows, :wasd, or a nonempty list of key mappings"},
          {:both,
           "controls.move.button_set: must be :arrows, :wasd, or a nonempty list of key mappings"},
          {[],
           "controls.move.button_set: must be :arrows, :wasd, or a nonempty list of key mappings"},
          {[{"", 0.5}], "controls.move.button_set: key must be a nonempty string or atom"},
          {[{{:mouse_button, :thumb}, 0.5}],
           "controls.move.button_set: mouse button key must be :left, :middle, or :right"},
          {[{"KeyI", :missing, 0.5}],
           "controls.move.button_set: dimension :missing is not a member of a declared vector input"},
          {[{"KeyI", :x, 1.1}],
           "controls.move.button_set: amount must be a finite number between -1 and 1"},
          {[{"KeyI", :x, :bad}],
           "controls.move.button_set: amount must be a finite number between -1 and 1"},
          {[{"KeyI", :x, 0.5}],
           "controls.move.button_set: vector dimension :x is ambiguous across declared inputs"}
        ] do
      options =
        Keyword.put(base, :controls,
          move: [
            type: :keyboard,
            button_set: button_set,
            inputs: [{:circle, :vector, :direction}, {:circle, :vector, :velocity}]
          ]
        )

      assert_raise ArgumentError, message, fn ->
        Actor.validate!(options)
      end
    end

    assert_raise ArgumentError,
                 "controls.move.button_set: contains duplicate key/dimension mapping \"KeyI\"/:x",
                 fn ->
                   Actor.validate!(
                     actors: [
                       circle: [
                         attributes: %{
                           x: %{value: 0, change_rate_base: 1},
                           y: %{value: 0, change_rate_base: 1}
                         },
                         vectors: [direction: {:x, :y}]
                       ]
                     ],
                     controls: [
                       move: [
                         type: :keyboard,
                         inputs: [{:circle, :vector, :direction}],
                         button_set: [{"KeyI", :x, 0.5}, {:KeyI, :x, -0.5}]
                       ]
                     ]
                   )
                 end
  end

  test "keyboard scalar mappings require exactly one declared scalar input" do
    options = [
      actors: [
        circle: [attributes: %{opacity: %{value: 1}, scale: %{value: 1}}]
      ],
      controls: [
        fade: [
          type: :keyboard,
          button_set: [{"KeyF", 0.5}],
          inputs: [{:circle, :attribute, :opacity}, {:circle, :attribute, :scale}]
        ]
      ]
    ]

    assert_raise ArgumentError,
                 "controls.fade.button_set: scalar key mapping is ambiguous across declared inputs",
                 fn -> Actor.validate!(options) end
  end

  test "trigger and mousemove controls validate their actor courses and vector bindings" do
    actors = [
      circle: [
        attributes: %{
          x: %{value: 10, change_rate_base: 20, boundaries: {0, 100}},
          y: %{value: 10, change_rate_base: 10, boundaries: {0, 50}}
        },
        vectors: [position: {:x, :y}]
      ]
    ]

    first = %{
      id: "first",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, target(40), milliseconds(100))]
    }

    second = %{
      id: "second",
      repeat: false,
      steps: [LushView.Actor.attr_move(:y, target(20), milliseconds(100))]
    }

    config =
      Actor.validate!(
        actors: actors,
        controls: [
          launch: [type: :trigger, courses: [{:circle, first}, {:circle, second}]],
          pointer: [type: :mousemove, mode: :target, inputs: [{:circle, :vector, :position}]]
        ]
      )

    assert Enum.map(config.controls.launch.courses, fn {actor, course} ->
             {actor, course.id}
           end) == [{"circle", "first"}, {"circle", "second"}]

    assert config.controls.pointer.mode == :target
    assert config.controls.pointer.inputs == [{"circle", :vector, :position}]
  end

  test "trigger and mousemove controls reject malformed courses, modes, and vectors" do
    actors = [
      circle: [
        attributes: %{
          x: %{value: 10, change_rate_base: 20},
          y: %{value: 10, change_rate_base: 10},
          z: %{value: 0, change_rate_base: 5}
        },
        vectors: [position: {:x, :y}, path: {:x, :y, :z}, horizontal: {:x}]
      ]
    ]

    valid_course = %{
      id: "first",
      repeat: false,
      steps: [LushView.Actor.attr_move(:x, add(1), milliseconds(100))]
    }

    assert_raise ArgumentError, ~r/courses.*nonempty list/, fn ->
      Actor.validate!(actors: actors, controls: [launch: [type: :trigger, courses: []]])
    end

    assert_raise ArgumentError, ~r/references unknown actor/, fn ->
      Actor.validate!(
        actors: actors,
        controls: [launch: [type: :trigger, courses: [{:missing, valid_course}]]]
      )
    end

    assert_raise ArgumentError, ~r/mode.*:target or :displacement/, fn ->
      Actor.validate!(
        actors: actors,
        controls: [
          pointer: [type: :mousemove, mode: :screen, inputs: [{:circle, :vector, :position}]]
        ]
      )
    end

    for inputs <- [
          [{:circle, :vector, :horizontal}],
          [{:circle, :vector, :position}, {:circle, :vector, :horizontal}],
          [{:circle, :attribute, :x}]
        ] do
      assert_raise ArgumentError, ~r/one vector binding containing exactly two attributes/, fn ->
        Actor.validate!(
          actors: actors,
          controls: [pointer: [type: :mousemove, mode: :displacement, inputs: inputs]]
        )
      end
    end
  end

  test "attribute and vector names use separate namespaces" do
    config =
      Actor.validate!(
        actors: [
          circle: [
            attributes: %{
              direction: %{value: 0, change_rate_base: 1},
              vertical: %{value: 0, change_rate_base: 1}
            },
            vectors: [direction: {:direction, :vertical}]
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
             {"circle", :attribute, :direction},
             {"circle", :vector, :direction}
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
                 "actors.circle.vectors.direction: must contain a nonempty tuple of attributes",
                 fn ->
                   Actor.validate!(
                     actors: [
                       circle: [
                         attributes: %{x: %{value: 0, change_rate_base: 10}},
                         vectors: [direction: [:x]]
                       ]
                     ]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: must contain a nonempty tuple of attributes",
                 fn ->
                   Actor.validate!(actors: [circle: [vectors: [direction: {}]]])
                 end

    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: contains duplicate vector member :x",
                 fn ->
                   Actor.validate!(
                     actors: [
                       circle: [
                         attributes: %{x: %{value: 0, change_rate_base: 10}},
                         vectors: [direction: {:x, :x}]
                       ]
                     ]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.attributes.x.change_rate_base: is required and must be a positive finite number for vector members",
                 fn ->
                   Actor.validate!(
                     actors: [circle: [attributes: %{x: %{value: 0}}, vectors: [direction: {:x}]]]
                   )
                 end

    assert_raise ArgumentError,
                 "actors.circle.vectors.direction: references unknown attribute :z",
                 fn ->
                   Actor.validate!(actors: [circle: [vectors: [direction: {:z}]]])
                 end
  end

  test "rejects reserved and invalid IDs, duplicates and unknown control bindings" do
    assert_raise ArgumentError, "actor name: name is reserved: :__lush__", fn ->
      Actor.validate!(actors: [__lush__: [attributes: %{}]])
    end

    assert Actor.validate!(actors: [{"circle", [attributes: %{x: %{value: 1}}]}]).actors["circle"]
    assert_raise ArgumentError, "actor ID must be a nonempty string other than __lush__", fn ->
      Actor.validate!(actors: [{123, [attributes: %{x: %{value: 1}}]}])
    end

    assert_raise ArgumentError, "actors: contains duplicate actor name :circle", fn ->
      Actor.validate!(actors: [circle: [attributes: %{}], circle: [attributes: %{}]])
    end

    assert_raise ArgumentError,
                 "controls.direction_keys.inputs: references unknown vector :direction on actor \"circle\"",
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
        circle: [
          attributes: %{
            x: %{value: 0, change_rate_base: 10},
            y: %{value: 0, change_rate_base: 10}
          },
          vectors: [direction: {:x, :y}]
        ]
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
                           steps: [LushView.Actor.attr_move(:z, add(1), milliseconds(100))]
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
                   steps: [LushView.Actor.attr_move(:x, target(10), milliseconds(100))]
                 }
               ]
             ]
           ).actors["circle"].initial_course.repeat
  end
end
