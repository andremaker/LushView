defmodule LushView.ActionCourseDslTest do
  import LushView.Actor, only: [add: 1, target: 1, flat_rate: 1, flat_rate: 2, base_rate: 1, base_rate: 2, milliseconds: 1]
  use ExUnit.Case, async: true

  alias LushView.ActionCourse
  alias LushView.ActorRuntime

  test "factor functions build transitions and validate numerical values" do
    import LushView.Actor, only: [attr_move: 3, attr_move: 4, target: 1, milliseconds: 1, flat_rate: 1, add: 1, base_rate: 1]

    assert attr_move(:opacity, target(0), milliseconds(500)) ==
             LushView.Actor.attr_move(:opacity, target(0), milliseconds(500))

    assert attr_move(:x, add(5), flat_rate(2), on_boundary: :stop_action).options ==
             [on_boundary: :stop_action]

    assert base_rate(0.5) == {:base_rate, 0.5}
    assert target({1, 2, 3}) == {:target, {1, 2, 3}}
    assert_raise ArgumentError, fn -> target(:invalid) end
    assert_raise ArgumentError, fn -> milliseconds(0) end
    assert_raise ArgumentError, fn -> flat_rate({1, :invalid}) end
    assert_raise ArgumentError, fn -> attr_move(:x, target(1), add(2)) end
  end

  test "accelerated rates use absolute acceleration with either rate factor" do
    for factor <- [flat_rate(12, acceleration: -32), base_rate(1, acceleration: -32)] do
      action = LushView.Actor.attr_move(:y, factor, milliseconds(750))
      {:ok, course} = ActionCourse.start_course(
        %{id: "jump", steps: [action], repeat: false},
        %{y: %{value: 0, change_rate_base: 12}}, 0
      )

      first = ActionCourse.advance_course(course, %{y: 0}, 250)
      assert_in_delta first.values.y, 2, 1.0e-9
      assert_in_delta first.change_rates.y, 4, 1.0e-9
      second = ActionCourse.advance_course(first.course, first.values, 500)
      assert_in_delta second.values.y, 2, 1.0e-9
      assert_in_delta second.change_rates.y, -4, 1.0e-9
      last = ActionCourse.advance_course(second.course, second.values, 750)
      assert_in_delta last.values.y, 0, 1.0e-9
      assert last.completed?
    end

    assert_raise ArgumentError, fn -> flat_rate(1, acceleration: :invalid) end
    assert_raise ArgumentError, fn -> base_rate(1, unknown: 2) end
  end

  test "actions require exactly two distinct rate, amount, and time factors" do
    assert LushView.Actor.attr_move(:height, add(40), milliseconds(500)) == %{
             __lush_action__: true,
             attribute: :height,
             factors: [add: 40, milliseconds: 500],
             options: []
           }

    refute function_exported?(LushView.Actor, :attr_move, 2)

    assert_raise ArgumentError, "an action must specify two different factor categories", fn ->
      LushView.Actor.attr_move(:height, add(40), target(100))
    end
  end

  test "steps accept one action or a concurrent action group with completion options" do
    first = LushView.Actor.attr_move(:height, add(40), milliseconds(500))
    second = LushView.Actor.attr_move(:opacity, target(0.5), milliseconds(300))

    assert ActionCourse.step([first, second], completion: :any) == %{
             __lush_step__: true,
             actions: [first, second],
             completion: :any
           }
  end

  test "initial action courses use sequential steps and don't require a closed loop" do
    action = LushView.Actor.attr_move(:x, add(10), milliseconds(100))

    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{x: %{value: 0, boundaries: {0, 100}}},
            initial_course: %{id: "rise", steps: [action], repeat: true}
          ]
        ]
      )

    started_at = socket.private.lush_view.actors["circle"].attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 250)
    assert socket.assigns.lush.circle.x == 25
  end

  test "runtime course advancement continues from the latest actor value" do
    attributes = %{x: %{value: 0, boundaries: {0, 100}}}

    {:ok, course} =
      ActionCourse.start_course(
        %{
          id: "incremental",
          steps: [LushView.Actor.attr_move(:x, add(10), milliseconds(1_000))],
          repeat: true
        },
        attributes,
        0
      )

    first = ActionCourse.advance_course(course, %{x: 0}, 500)
    second = ActionCourse.advance_course(first.course, %{x: 20}, 1_000)

    assert first.values.x == 5
    assert second.values.x == 25
    assert second.course.progress.sampled_at == 1_000

    delayed = ActionCourse.advance_course(course, %{x: 0}, 2_500)
    resumed = ActionCourse.advance_course(delayed.course, delayed.values, 3_000)

    assert delayed.values.x == 25
    assert delayed.course.progress.cycle == 2
    assert resumed.values.x == 30
  end

  test "a repeating zero-duration course is inert and does not schedule actor ticks" do
    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{x: %{value: 5}},
            initial_course: %{
              id: "zero-duration",
              steps: [LushView.Actor.attr_move(:x, add(0), flat_rate(10))],
              repeat: true
            }
          ]
        ]
      )

    actor_runtime = socket.private.lush_view
    actor_state = actor_runtime.actors["circle"]
    sample = ActionCourse.sample_course(actor_state.active_course, 1_000)

    assert sample.values.x == 5
    assert sample.change_rates.x == 0
    assert sample.completed?
    assert actor_state.active_course_completed?
    refute Map.get(actor_runtime, :actor_tick_scheduled?, false)
  end

  test "concurrent actions progress together and respect each attribute boundary" do
    actions =
      ActionCourse.step([
        LushView.Actor.attr_move(:x, add(20), milliseconds(100)),
        LushView.Actor.attr_move(:opacity, target(0.5), milliseconds(200))
      ])

    socket =
      LushView.lush(
        %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}}},
        actors: [
          circle: [
            attributes: %{
              x: %{value: 0, boundaries: {0, 10}},
              opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
            },
            initial_course: %{id: "mixed", steps: [actions], repeat: false}
          ]
        ]
      )

    started_at = socket.private.lush_view.actors["circle"].attributes.x.sampled_at
    socket = ActorRuntime.advance(socket, started_at + 100)

    assert socket.assigns.lush.circle.x == 10
    assert_in_delta socket.assigns.lush.circle.opacity, 0.75, 0.0001
  end

  test "a step can advance when its first concurrent action completes" do
    definition = %{
      id: "staggered",
      steps: [
        ActionCourse.step(
          [
            LushView.Actor.attr_move(:x, add(10), milliseconds(100)),
            LushView.Actor.attr_move(:opacity, add(-1), milliseconds(200))
          ],
          completion: :any
        ),
        LushView.Actor.attr_move(:x, add(10), milliseconds(100))
      ],
      repeat: false
    }

    attributes = %{
      x: %{value: 0, boundaries: {0, 100}},
      opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 100)

    assert sample.values.x == 10
    assert_in_delta sample.values.opacity, 0.5, 0.0001
    assert sample.change_rates.opacity == 0
  end

  test "boundary policy can stop an action when it first becomes blocked" do
    attributes = %{x: %{value: 0, boundaries: {0, 10}}}

    stop_course = %{
      id: "stop-at-wall",
      steps: [
        LushView.Actor.attr_move(:x, add(20), milliseconds(100), [on_boundary: :stop_action])
      ],
      repeat: false
    }

    clamp_course = %{
      id: "clamp-at-wall",
      steps: [LushView.Actor.attr_move(:x, add(20), milliseconds(100))],
      repeat: false
    }

    {:ok, stop_course} = ActionCourse.start_course(stop_course, attributes, 0)
    {:ok, clamp_course} = ActionCourse.start_course(clamp_course, attributes, 0)

    stopped = ActionCourse.sample_course(stop_course, 75)
    clamped = ActionCourse.sample_course(clamp_course, 75)

    assert stopped.values.x == 10
    assert stopped.completed?
    assert clamped.values.x == 10
    refute clamped.completed?
  end

  test "an accelerated action returns to the boundary before stopping" do
    action = LushView.Actor.attr_move(:y, flat_rate(48, acceleration: -96), milliseconds(1500),
      on_boundary: :stop_action)

    {:ok, course} = ActionCourse.start_course(
      %{id: "jump", steps: [action], repeat: false},
      %{y: %{value: 0, boundaries: {0, 1_000_000_000}}}, 0
    )

    first = ActionCourse.advance_course(course, %{y: 0}, 250)
    assert_in_delta first.values.y, 9, 1.0e-9
    refute first.completed?
    apex = ActionCourse.advance_course(first.course, first.values, 500)
    assert_in_delta apex.values.y, 12, 1.0e-9
    landing = ActionCourse.advance_course(apex.course, apex.values, 1000)
    assert_in_delta landing.values.y, 0, 1.0e-9
    assert landing.completed?
    assert landing.change_rates.y == 0
  end

  test "stopping at a boundary records its exact value after incremental samples" do
    for {start, rate, acceleration, boundary} <- [{0, 48, -96, 0}, {100, -48, 96, 100}],
        interval <- [7, 13, 17, 23, 31, 33, 50, 99, 111, 137] do
      action = LushView.Actor.attr_move(:y, flat_rate(rate, acceleration: acceleration),
        milliseconds(1500), on_boundary: :stop_action)

      {:ok, course} = ActionCourse.start_course(
        %{id: "return", steps: [action], repeat: false},
        %{y: %{value: start, boundaries: {0, 100}}}, 0
      )

      # Use a non-divisor of the flight duration to exercise accumulated rounding.
      sample = Enum.reduce(1..200, {course, %{y: start}, nil}, fn tick, {cursor, values, _} ->
        result = ActionCourse.advance_course(cursor, values, tick * interval)
        {result.course, result.values, result}
      end) |> elem(2)

      assert sample.completed?
      assert sample.values.y == boundary
      assert sample.change_rates.y == 0
    end
  end

  test "a boundary stop stores the boundary exactly for fractional trajectories" do
    for acceleration <- [0, 0.1] do
      action = LushView.Actor.attr_move(:y, flat_rate(10.3, acceleration: acceleration),
        milliseconds(100_000), on_boundary: :stop_action)

      {:ok, course} = ActionCourse.start_course(
        %{id: "wall", steps: [action], repeat: false},
        %{y: %{value: 2.3, boundaries: {0, 10.1}}}, 0
      )

      sample = ActionCourse.sample_course(course, 100_000)
      assert sample.completed?
      assert sample.values.y == 10.1
    end
  end

  test "a stop policy preserves the endpoint when the duration ends before the boundary" do
    action = LushView.Actor.attr_move(:y, flat_rate(2), milliseconds(500),
      on_boundary: :stop_action)

    {:ok, course} = ActionCourse.start_course(
      %{id: "short", steps: [action], repeat: false},
      %{y: %{value: 0, boundaries: {0, 10}}}, 0
    )

    sample = ActionCourse.sample_course(course, 500)
    assert sample.completed?
    assert sample.values.y == 1
  end

  test "attributes supply the default boundary policy for actions" do
    action = LushView.Actor.attr_move(:y, flat_rate(20), milliseconds(1000))
    attributes = %{y: %{value: 0, boundaries: {0, 10}, on_boundary: :stop_action}}

    {:ok, course} = ActionCourse.start_course(%{id: "rise", steps: [action], repeat: false}, attributes, 0)
    sample = ActionCourse.sample_course(course, 750)
    assert sample.values.y == 10
    assert sample.completed?
    assert ActionCourse.course_to_json_map(course)["boundary_policies"] == %{"y" => :stop_action}

    assert_raise ArgumentError, ~r/on_boundary/, fn ->
      LushView.Actor.validate!(actors: [pilot: [attributes: %{y: %{value: 0, on_boundary: :invalid}}]])
    end

    override = LushView.Actor.attr_move(:y, flat_rate(20), milliseconds(1000), on_boundary: :clamp)
    {:ok, course} = ActionCourse.start_course(%{id: "clamp", steps: [override], repeat: false}, attributes, 0)
    refute ActionCourse.sample_course(course, 750).completed?
  end

  test "vector components use their own attribute boundary policies" do
    action = LushView.Actor.attr_move(:position, flat_rate({20, 20}), milliseconds(1000))
    attributes = %{
      x: %{value: 0, boundaries: {0, 100}},
      y: %{value: 0, boundaries: {0, 10}, on_boundary: :stop_action}
    }

    {:ok, course} = ActionCourse.start_course(
      %{id: "vector", steps: [action], repeat: false}, attributes, 0, [position: {:x, :y}]
    )

    sample = ActionCourse.sample_course(course, 750)
    assert sample.values == %{x: 15, y: 10}
    assert sample.change_rates == %{x: 20, y: 0}
    refute sample.completed?
    assert ActionCourse.sample_course(course, 1000).completed?
  end

  test "base rate multipliers derive a course rate from the actor attribute config" do
    attributes = %{x: %{value: 0, change_rate_base: 20}}

    definition = %{
      id: "half-rate",
      steps: [LushView.Actor.attr_move(:x, base_rate(0.5), milliseconds(100))],
      repeat: false
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 50)
    assert sample.values.x == 0.5
    assert sample.change_rates.x == 10
  end

  test "start_course accepts target actions with a keyword base rate magnitude" do
    attributes = %{x: %{value: 150, change_rate_base: 180, boundaries: {40, 360}}}

    definition = %{
      id: "demo-forward",
      steps: [LushView.Actor.attr_move(:x, target(360), base_rate(1))]
    }

    assert {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.advance_course(course, %{x: 150}, 500)
    assert sample.values.x == 240
    assert sample.change_rates.x == 180
  end

  test "positive rate magnitudes follow target direction through advancement and replacement" do
    attributes = %{x: %{value: 100, change_rate_base: 20}}

    reverse_definition = %{
      id: "reverse",
      steps: [LushView.Actor.attr_move(:x, target(0), base_rate(1))],
      repeat: false
    }

    {:ok, reverse_course} = ActionCourse.start_course(reverse_definition, attributes, 0)
    reversed = ActionCourse.advance_course(reverse_course, %{x: 100}, 1_000)
    assert reversed.values.x == 80
    assert reversed.change_rates.x == -20

    replacement_attributes = %{x: %{value: reversed.values.x, change_rate_base: 20}}

    {:ok, replacement} =
      ActionCourse.start_course(
        %{id: "forward", steps: [LushView.Actor.attr_move(:x, target(100), base_rate(1))]},
        replacement_attributes,
        1_000
      )

    advanced = ActionCourse.advance_course(replacement, %{x: 80}, 1_500)
    assert advanced.values.x == 90
    assert advanced.change_rates.x == 20
  end

  test "rate plus time preserves the explicitly signed rate" do
    attributes = %{x: %{value: 10}}

    definition = %{
      id: "signed-rate",
      steps: [LushView.Actor.attr_move(:x, flat_rate(-4), milliseconds(1_000))]
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 500)

    assert sample.values.x == 8
    assert sample.change_rates.x == -4
  end

  test "vector amount and rate factors map by dimension across actor vectors" do
    attributes = %{
      x: %{value: 0},
      y: %{value: 0},
      u: %{value: 10},
      v: %{value: 20},
      p: %{value: 0},
      q: %{value: 0},
      m: %{value: 0, change_rate_base: 20},
      n: %{value: 0, change_rate_base: 80}
    }

    vectors = [
      position: {:x, :y},
      offset: {:u, :v},
      goal: {:p, :q},
      scaled: {:m, :n}
    ]

    definition = %{
      id: "vector-factors",
      repeat: false,
      steps: [
        ActionCourse.step([
          LushView.Actor.attr_move(:position, add({40, -20}), milliseconds(500)),
          LushView.Actor.attr_move(:offset, flat_rate({10, -20}), milliseconds(1_000)),
          LushView.Actor.attr_move(:goal, target({20, -10}), flat_rate({10, 5})),
          LushView.Actor.attr_move(:scaled, base_rate({0.5, 0.25}), milliseconds(1_000))
        ])
      ]
    }

    assert {:ok, course} = ActionCourse.start_course(definition, attributes, 0, vectors)

    assert get_in(ActionCourse.course_to_json_map(course), [
             "steps",
             Access.at(0),
             "actions",
             Access.at(0),
             "factors",
             :add
           ]) ==
             [40, -20]

    sample = ActionCourse.sample_course(course, 250)

    assert sample.values == %{
             x: 20.0,
             y: -10.0,
             u: 12.5,
             v: 15.0,
             p: 2.5,
             q: -1.25,
             m: 2.5,
             n: 5.0
           }

    assert sample.change_rates == %{
             x: 80.0,
             y: -40.0,
             u: 10,
             v: -20,
             p: 10,
             q: -5,
             m: 10,
             n: 20
           }
  end

  test "vector amount and rate derive independent dimension times without ending early" do
    attributes = %{x: %{value: 0}, y: %{value: 0}}
    vectors = [position: {:x, :y}]

    definition = %{
      id: "vector-derived-times",
      repeat: false,
      steps: [LushView.Actor.attr_move(:position, add({10, 20}), flat_rate({10, 5}))]
    }

    assert {:ok, course} = ActionCourse.start_course(definition, attributes, 0, vectors)
    halfway = ActionCourse.sample_course(course, 1_000)

    assert halfway.values == %{x: 10.0, y: 5.0}
    assert halfway.change_rates == %{x: 0, y: 5}
    refute halfway.completed?

    finished = ActionCourse.sample_course(course, 4_000)
    assert finished.values == %{x: 10.0, y: 20.0}
    assert finished.completed?
  end

  test "vector factor dimensions must match the target actor vector" do
    attributes = %{x: %{value: 0}, y: %{value: 0}}
    vectors = [position: {:x, :y}]

    definition = %{
      id: "wrong-vector-dimensions",
      steps: [LushView.Actor.attr_move(:position, add({10}), milliseconds(500))]
    }

    assert {:error, "add vector for :position must be a tuple with 2 dimensions"} =
             ActionCourse.start_course(definition, attributes, 0, vectors)

    assert_raise ArgumentError, "add must be a finite number or tuple of numbers", fn ->
      add([10, 20])
    end
  end

  test "any completion waits for one whole vector action or one scalar action" do
    attributes = %{x: %{value: 0}, y: %{value: 0}, z: %{value: 0}}
    vectors = [position: {:x, :y}]

    definition = %{
      id: "vector-any-completion",
      repeat: false,
      steps: [
        ActionCourse.step(
          [
            LushView.Actor.attr_move(:position, add({10, 20}), flat_rate({10, 10})),
            LushView.Actor.attr_move(:z, add(15), milliseconds(1_500))
          ],
          completion: :any
        )
      ]
    }

    assert {:ok, course} = ActionCourse.start_course(definition, attributes, 0, vectors)
    sample = ActionCourse.sample_course(course, 1_500)

    assert sample.values == %{x: 10.0, y: 15.0, z: 15.0}
    assert sample.completed?
  end

  test "amount plus time derives a negative rate from a negative amount" do
    attributes = %{x: %{value: 20}}

    definition = %{
      id: "negative-amount",
      steps: [LushView.Actor.attr_move(:x, add(-10), milliseconds(1_000))]
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 500)

    assert sample.values.x == 15
    assert sample.change_rates.x == -10
  end

  test "starting a course rejects a nonpositive rate magnitude without raising" do
    attributes = %{x: %{value: 100, change_rate_base: 20}}
    definition = %{id: "invalid", steps: [LushView.Actor.attr_move(:x, target(0), flat_rate(0))]}

    assert {:error, reason} = ActionCourse.start_course(definition, attributes, 0)
    assert reason =~ "rate magnitude must be finite and positive"
  end

  test "a nonpositive amount-rate magnitude in any step is rejected at course start" do
    attributes = %{x: %{value: 0, change_rate_base: 20}}

    for {rate_key, magnitude} <- [{:rate, 0}, {:base_rate, 0}, {:base_rate, -1}] do
      action = LushView.Actor.attr_move(:x, target(20), flat_rate(1))
      action = %{action | factors: [{:target, 20}, {rate_key, magnitude}]}

      definition = %{
        id: "invalid-later-#{rate_key}-#{magnitude}",
        steps: [
          LushView.Actor.attr_move(:x, add(10), milliseconds(100)),
          action
        ],
        repeat: false
      }

      assert {:error, reason} = ActionCourse.start_course(definition, attributes, 0)
      assert reason =~ "rate magnitude must be finite and positive"
    end
  end

  test "a state-dependent target overflow safely completes sampled and advanced courses" do
    attributes = %{x: %{value: 0}}

    definition = %{
      id: "dynamic-target-overflow",
      steps: [
        LushView.Actor.attr_move(:x, add(-1.0e308), milliseconds(1_000)),
        LushView.Actor.attr_move(:x, target(1.0e308), flat_rate(1.0e100))
      ],
      repeat: false
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)

    sampled = ActionCourse.sample_course(course, 1_000)
    assert sampled.values.x == -1.0e308
    assert sampled.change_rates.x == 0
    assert sampled.completed?
    assert sampled.invalid_reason == "action factor resolution overflowed finite numeric range"

    advanced = ActionCourse.advance_course(course, %{x: 0}, 1_000)
    assert advanced.values.x == -1.0e308
    assert advanced.change_rates.x == 0
    assert advanced.completed?
    assert advanced.invalid_reason == "action factor resolution overflowed finite numeric range"
    assert advanced.course.progress.invalid_reason == advanced.invalid_reason
  end

  test "zero amount-rate actions skip their step by default" do
    attributes = %{x: %{value: 5}}

    definition = %{
      id: "skip-zero",
      steps: [
        LushView.Actor.attr_move(:x, add(0), flat_rate(10)),
        LushView.Actor.attr_move(:x, add(10), milliseconds(1_000))
      ],
      repeat: false
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 500)

    assert sample.values.x == 10
    assert sample.change_rates.x == 10
    refute sample.completed?
  end

  test "zero amount-rate actions can end the course" do
    attributes = %{x: %{value: 5}}

    definition = %{
      id: "end-zero",
      steps: [
        LushView.Actor.attr_move(:x, add(0), flat_rate(10), [on_zero: :end_course]),
        LushView.Actor.attr_move(:x, add(10), milliseconds(1_000))
      ],
      repeat: false
    }

    {:ok, course} = ActionCourse.start_course(definition, attributes, 0)
    sample = ActionCourse.sample_course(course, 500)

    assert sample.values.x == 5
    assert sample.change_rates.x == 0
    assert sample.completed?
  end

  test "zero action cancels its concurrent step and end_course takes priority" do
    attributes = %{x: %{value: 5}, y: %{value: 0}, z: %{value: 2}}

    skip_definition = %{
      id: "skip-concurrent-zero",
      steps: [
        ActionCourse.step([
          LushView.Actor.attr_move(:x, add(0), flat_rate(10)),
          LushView.Actor.attr_move(:y, add(10), milliseconds(1_000))
        ]),
        LushView.Actor.attr_move(:y, add(10), milliseconds(1_000))
      ],
      repeat: false
    }

    {:ok, skip_course} = ActionCourse.start_course(skip_definition, attributes, 0)
    skipped = ActionCourse.sample_course(skip_course, 500)

    assert skipped.values == %{x: 5, y: 5, z: 2}
    assert skipped.change_rates == %{x: 0, y: 10, z: 0}
    refute skipped.completed?

    end_definition = %{
      id: "end-concurrent-zero",
      steps: [
        ActionCourse.step([
          LushView.Actor.attr_move(:x, add(0), flat_rate(10), [on_zero: :skip_step]),
          LushView.Actor.attr_move(:y, add(0), flat_rate(10), [on_zero: :end_course]),
          LushView.Actor.attr_move(:z, add(10), milliseconds(1_000))
        ]),
        LushView.Actor.attr_move(:z, add(10), milliseconds(1_000))
      ],
      repeat: false
    }

    {:ok, end_course} = ActionCourse.start_course(end_definition, attributes, 0)
    ended = ActionCourse.sample_course(end_course, 500)

    assert ended.values == attributes_values(attributes)
    assert ended.change_rates == %{x: 0, y: 0, z: 0}
    assert ended.completed?
  end

  test "on_zero does not change explicit timed no-ops and validates its value" do
    attributes = %{x: %{value: 5}}

    for action <- [
          LushView.Actor.attr_move(:x, add(0), milliseconds(350), [on_zero: :end_course]),
          LushView.Actor.attr_move(:x, flat_rate(0), milliseconds(350), [on_zero: :end_course])
        ] do
      {:ok, course} =
        ActionCourse.start_course(%{id: "timed-noop", steps: [action]}, attributes, 0)

      sample = ActionCourse.sample_course(course, 100)
      assert sample.values.x == 5
      assert sample.completed? == false
    end

    assert_raise ArgumentError, "on_zero must be :skip_step or :end_course", fn ->
      LushView.Actor.attr_move(:x, add(0), flat_rate(10), [on_zero: :ignore])
    end
  end

  defp attributes_values(attributes),
    do: Map.new(attributes, fn {name, config} -> {name, config.value} end)
end
