defmodule LushView.ActorTest do
  use ExUnit.Case, async: true

  alias LushView.Actor

  test "normalizes actors, attributes, vectors and controls without discarding options" do
    config =
      Actor.validate!(
        actors: [
          character: [
            attributes: %{
              x: %{value: 100, change_rate_base: 180, boundaries: 40..360},
              y: %{value: 80, change_rate_base: 120, boundaries: [40, 260]},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            vectors: [direction: [:x, :y]],
            reconciliation: :client_responsive,
            initial_course: %{id: "patrol"},
            application_option: :keep
          ]
        ],
        controls: [
          direction_keys: [
            type: :keyboard,
            inputs: [{:character, :vector, :direction}],
            enabled: false,
            application_option: :keep
          ]
        ]
      )

    assert config.actors.character.attributes.x == %{
             value: 100,
             change_rate_base: 180,
             boundaries: {40, 360}
           }

    assert config.actors.character.attributes.y.boundaries == {40, 260}
    assert config.actors.character.attributes.opacity.boundaries == {0.0, 1.0}
    assert config.actors.character.vectors == %{direction: [:x, :y]}
    assert config.actors.character.reconciliation == :client_responsive
    assert config.actors.character.initial_course == %{id: "patrol"}
    assert config.actors.character.application_option == :keep
    assert config.controls.direction_keys.inputs == [{:character, :vector, :direction}]
    assert config.controls.direction_keys.enabled == false
    assert config.controls.direction_keys.application_option == :keep
  end

  test "attribute and vector names use separate namespaces" do
    config =
      Actor.validate!(
        actors: [
          character: [
            attributes: %{direction: %{value: 0, change_rate_base: 1}},
            vectors: [direction: [:direction]]
          ]
        ],
        controls: [
          move: [
            type: :keyboard,
            inputs: [
              {:character, :attribute, :direction},
              {:character, :vector, :direction}
            ]
          ]
        ]
      )

    assert config.controls.move.inputs == [
             {:character, :attribute, :direction},
             {:character, :vector, :direction}
           ]
  end

  test "explicit attribute maps require numeric values and reject shorthand" do
    assert_raise ArgumentError, "actors.character.attributes.x: must be an explicit map containing :value", fn ->
      Actor.validate!(actors: [character: [attributes: %{x: 100}]])
    end

    assert_raise ArgumentError, "actors.character.attributes.x.value: must be a finite number", fn ->
      Actor.validate!(actors: [character: [attributes: %{x: %{value: "100"}}]])
    end
  end

  test "vectors must be nonempty, unique, known atom attributes with base change rates" do
    assert_raise ArgumentError, "actors.character.vectors.direction: must contain a nonempty list of attributes", fn ->
      Actor.validate!(actors: [character: [vectors: [direction: []]]])
    end

    assert_raise ArgumentError, "actors.character.vectors.direction: contains duplicate vector member :x", fn ->
      Actor.validate!(
        actors: [character: [attributes: %{x: %{value: 0, change_rate_base: 10}}, vectors: [direction: [:x, :x]]]]
      )
    end

    assert_raise ArgumentError, "actors.character.attributes.x.change_rate_base: is required and must be a positive finite number for vector members", fn ->
      Actor.validate!(
        actors: [character: [attributes: %{x: %{value: 0}}, vectors: [direction: [:x]]]]
      )
    end

    assert_raise ArgumentError, "actors.character.vectors.direction: references unknown attribute :z", fn ->
      Actor.validate!(actors: [character: [vectors: [direction: [:z]]]])
    end
  end

  test "rejects reserved names, nonatom names, duplicates and unknown control bindings" do
    assert_raise ArgumentError, "actor name: name is reserved: :__lush__", fn ->
      Actor.validate!(actors: [__lush__: [attributes: %{}]])
    end

    assert_raise ArgumentError, "actor name: must be an atom", fn ->
      Actor.validate!(actors: [{"character", [attributes: %{x: %{value: 1}}]}])
    end

    assert_raise ArgumentError, "actors: contains duplicate actor name :character", fn ->
      Actor.validate!(actors: [character: [attributes: %{}], character: [attributes: %{}]])
    end

    assert_raise ArgumentError, "controls.direction_keys.inputs: references unknown vector :direction on actor :character", fn ->
      Actor.validate!(
        actors: [character: [attributes: %{x: %{value: 0}}]],
        controls: [
          direction_keys: [
            type: :keyboard,
            inputs: [{:character, :vector, :direction}]
          ]
        ]
      )
    end
  end

  test "validates numeric boundaries and ascending integer ranges" do
    assert_raise ArgumentError, "actors.character.attributes.x.boundaries: minimum must not exceed maximum", fn ->
      Actor.validate!(actors: [character: [attributes: %{x: %{value: 0, boundaries: {10, 0}}}]])
    end

    assert_raise ArgumentError, "actors.character.attributes.x.boundaries: must be an ascending integer range or numeric endpoint pair", fn ->
      Actor.validate!(actors: [character: [attributes: %{x: %{value: 0, boundaries: 10..0//-1}}]])
    end
  end
end
