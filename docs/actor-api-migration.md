# Actor API migration

This document specifies the proposed migration from movement targets to actors,
named attributes, vectors, and controls. The examples describe the intended
API, not the current implementation.

## Consumer interface

A LiveView declares actors and controls once. LushView supplies the same
contract to the server and browser runtimes.

```elixir
lush(socket,
  actors: [
    character: [
      attributes: %{
        x: %{value: 100, change_rate_base: 180, boundaries: 40..360},
        y: %{value: 80, change_rate_base: 180, boundaries: 40..260},
        opacity: %{value: 1.0, boundaries: {0.0, 1.0}}
      },
      vectors: [
        direction: {:x, :y}
      ],
      reconciliation: :client_responsive
    ]
  ],
  controls: [
    direction_keys: [
      type: :keyboard,
      inputs: [{:character, :vector, :direction}]
    ]
  ]
)
```

The default assign is `:lush`, with a configurable name. Current values are
available as `@lush.character.x`, `@lush.character.y`, and
`@lush.character.opacity`. The whole actor can be passed to a function
component as `<.character {@lush.character} />`. The component receives the
named values and the library metadata under the reserved actor key
`:__lush__`. Spreading those props does not bind values to a DOM element or
make the browser update that element automatically. Renderer binding is a
separate component contract described below.

## Attributes and vectors

- Actor, control, attribute, and vector names are atoms. The name
  `:__lush__` is reserved for library metadata.
- Every attribute has an explicit map with an initial `:value`, optional
  `:boundaries`, and, when used by a vector, a positive `:change_rate_base`.
  Bare-value shorthand is not supported.
- Boundaries belong to attributes and apply to all controls and courses that
  change them. Support integer ranges and numeric endpoint pairs, including
  floating-point values.
- Declare vectors as keyword names mapped to nonempty tuples of distinct actor
  attributes, such as `vectors: [position: {:x, :y}]`. A vector can be reused
  by multiple controls or server behaviors. Attribute and vector names occupy
  separate namespaces.
- A vector input is a fraction map keyed by its member attributes. Missing
  members have fraction zero. Controls bound to the same vector add their
  fraction maps first; normalize the combined vector only when its magnitude
  exceeds 1. Multiply each resulting fraction by that attribute's
  `:change_rate_base` to obtain its current `:change_rate`. Preserve magnitudes
  at or below 1, including partial input and the zero vector. Apply the same
  calculation and validation on the browser and server.
- A direct attribute input supplies a raw change rate, rather than a multiplier.
  Current rates have direction and may be zero. Base rates remain configured
  capacities, including for reconciliation when current rates are zero.
- The server derives rates for bound controls from their declared inputs and
  attribute bases. It does not accept client supplied change rates as control
  authority. Boundary rules apply after contributions are combined.

Validate configuration and bindings early. Reject unknown actors, attributes,
vectors and vector members, invalid boundary definitions, and invalid rates.
The exact errors and handling of malformed input payloads remain to be defined.

## Controls and courses

A control binding identifies the actor, target kind, and target name:

```elixir
{:character, :vector, :direction}
{:character, :attribute, :opacity}
```

Controls are independent of the rendered element and may influence multiple
actors or values. An actor may receive influence from multiple controls. Input
availability determines whether a control can produce new influence; disabling
it does not itself stop, replace, or invalidate an active course. Enforce that
availability on the browser and server. Controls have an `:enabled` boolean,
defaulting to `true`. Their `:resume_held_keys` boolean also defaults to `true`;
when false, a key held through a disable/re-enable cycle must be released and
pressed again before it produces input. Disabling a control preserves its
existing input contributions and does not change active course state.

Contributions bound to the same vector are summed as fractions before
normalization. Direct attribute inputs bound to the same attribute and inputs
from different vectors that overlap an attribute do not yet have a composition
rule; the runtime reports an error for those combinations without rejecting
the declaration globally.

### Keyboard binding migration gap

The current named-actor keyboard control handles both arrow keys and WASD
directly. Its declaration has no configurable key-to-input binding or key
scheme, so the legacy demo's Arrow/WASD selector is retained as UI but does not
change which keys the named control accepts. Add declarative keyboard bindings
or schemes to the library control API, and migrate the selector to that API
before treating it as functional. Cover custom bindings, scheme changes while
keys are held, and key release behavior in browser tests.

An actor may declare an `:initial_course`; it starts at the actor's configured
attribute values and the actor initialization timestamp. A course is a
sequential `steps` list. A step is one action or `step([...])`, a concurrent
group. Each action supplies exactly two factor entries, and their identities
must belong to distinct categories among amount, rate, and time; the third
category is derived. Amount can be an additive change or a target
value, rate can be a fixed value or multiplier of `change_rate_base`, and time
uses milliseconds. The factor pairing defines direction consistently:

An action may target an attribute or a named actor vector. For vector actions,
`add`, `target`, `rate`, and `base_rate` take ordered tuples whose size must
match the target vector's number of dimensions; each dimension is applied to
the corresponding vector member. A vector of factors can therefore be reused
with any actor vector of the same dimension count. `milliseconds` remains one
scalar duration shared by all dimensions. When amount and rate derive duration,
each dimension derives its own duration; the vector action completes when all
of its dimensions complete. A step's `:all` or `:any` completion applies to
whole actions, including vector actions, rather than individual dimensions.
For amount-plus-rate vector actions, a zero amount in one dimension holds that
dimension still; `on_zero` applies when the entire vector action is a zero
amount/rate no-op.

For example, with `vectors: [position: {:x, :y}]`, this moves both coordinates
by the specified amounts over 500 ms:

```elixir
ActionCourse.action(:position, add: {40, -20}, milliseconds: 500)
```

- Amount with rate treats `rate` or the resolved `base_rate` as a positive
  magnitude. The signed amount determines direction; zero or negative rate
  magnitudes are invalid. A zero amount resolves to zero effective rate and
  zero duration.
- Rate with time preserves the declared signed rate and derives the amount.
- Amount with time derives a signed rate from the signed amount.

All actions are checked when a course is installed for statically knowable
rate magnitudes and required base rates. Invalid amount/rate magnitudes and
missing base rates reject installation even when they occur in a later step. A
later step can still fail when a factor depends on the value at that step's start;
for example, subtracting opposite finite extremes can overflow while resolving
a target. In that case, the course completes at its current values, reports an
`invalidReason`, and zeros its rates instead of throwing during frame
advancement.

A target is interpreted from the attribute value when its action starts. At the
end of the last step, `repeat: true` starts step 1 again from the attributes'
current values; otherwise the course holds the final values.

`step(actions, completion: :all | :any)` determines when the next step starts.
Actions still in progress are cancelled when the step advances. `on_boundary`
is an action option: `:clamp` (the default) continues the timeline while the
value is constrained, and `:stop_action` ends that action when the boundary
blocks it.
`on_zero: :skip_step | :end_course` applies only when an amount+rate action
resolves to zero amount and zero duration. It defaults to `:skip_step`, which
cancels the concurrent group and advances to the next step; `:end_course` ends
the course immediately and takes precedence within a group. Explicit timed
no-ops are unaffected by `on_zero`.

The server can replace a course with `LushView.set_action_course/3`. A
replacement starts at the actor's current logical attribute values at the
replacement timestamp; the caller supplies a new `id`, `steps`, and optional
`repeat` flag. The active course is included in actor samples and browser
snapshots for the renderer. Course identity identifies the active behavior; a
change of identity alone must not force a position snap. A forced course can
invalidate the previous course, while the reconciliation policy decides
position correction. Rejected inputs should result in invalidation via a forced
new course when that behavior is implemented. Control disabling and course
replacement are separate operations.

## Reconciliation and rendering

The configured reconciliation policy governs synchronization. In the
client-responsive policy, the client predicts immediately and compares its
current logical state with the raw values in the latest server sample. The
sample timestamp does not project the server position for this threshold
comparison. When divergence exceeds the configured threshold, the client snaps
to the raw reported position and keeps its current logical rates. A snap does
not itself alter the active course; any course update follows the separate
course identity rules. The runtime may still expose the elapsed server
projection for telemetry, but it does not use that projection to decide
whether to snap. Within tolerance, the server pursues the client target at the
applicable base rate. Pursuit applies regardless of whether either side is
currently moving, and proceeds toward the target even when the server is ahead.

Under `:furthest_progress`, the browser sends only the active server-selected
course ID and a requested cycle, step, and remaining time. The server compares
that cursor with its own, ordering repeat cycle first, then step index, then
smaller remaining time. The browser never supplies endpoint values, rates, or a
course definition. If its requested cursor is farther, the server advances its
configured course toward that point and starts the next configured course from
the resulting server values. Catch-up advances one course segment per actor
tick, so a large repeat request does not run an unbounded replay in one LiveView
event. A newer trigger that reports the locally active, still-catching-up
course queues its cursor and configured transition in order; a trigger without
a cursor cancels the pending catch-up and starts from current server state.
Malformed or unrelated cursors are ignored in favor of starting the configured
course from current server state. If a future step's claimed remaining time
proves invalid while catching up, the server keeps the values it has computed
so far and starts the configured course from those values; it does not rewind.
The requested cursor is still a client claim about progress, not a trusted
endpoint: the server validates it against the selected course and computes all
values itself. The resulting server snapshot tells the browser to adopt the raw
reported server position for this transition even when the normal threshold
would preserve the local position.

After a client-responsive snap, browser reports use a separate pre-snap logical
trajectory for the duration equal to the server sample's age at the instant of
the snap. That trajectory keeps advancing with later input and course changes;
the visible actor remains at the snapped position and follows its current
course. Reports are timestamped when generated, so normal transit projection is
applied once by the server. Transit does not extend the client-side recovery
window. Without an aligned server clock, the recovery window is zero.

Under `:client_authoritative`, validated client samples are projected to server
time, constrained by boundaries, and adopted directly. This policy does not
pursue the client position. If an action course is active, the server keeps its
configured course cursor and advances its timeline, while actor values continue
from the adopted sample and accepted rates. A sample does not implicitly
invalidate or replace the course.

Reconcile attributes together only when they belong to the same declared
vector. Assess each vector independently using the resultant magnitude of its
divergence, as agreed for the existing reconciliation policy. Avoid grouping
attributes with incompatible units, such as pixel position and opacity, in one
reconciled vector: their combined magnitude has no consistent meaning. A more
general comparison policy can be designed later.

Logical values, rates, courses, and reconciliation are independent of the DOM.
Actor values and metadata are available through LiveView change tracking under
the configurable assign; library runtime state remains namespaced in socket
private state. A component uses `LushView.actor_bindings/2` to connect actor
attributes to its HTML or SVG attributes; the browser renderer then presents
actor state through those bindings while leaving application values and
component structure independent.

### Browser framework interface

Lush exposes its browser API as `window.LushView` (also reachable through
`globalThis.LushView`). The interface is organized by framework capability;
actor state is its first public namespace. `actors.get(name, {within})` and
`actors.list({within})` provide read-only current state, actor configuration,
latest server sample, projected server values, reconciliation decisions, and
control metadata. `within` scopes actor names to a mounted LiveView root so
different views may use the same actor name. `events.on("actor:update", fn)`
subscribes to accepted server samples and local control changes, and returns an
unsubscribe function. The interface removes a view's actors when its hook is
destroyed. Demo telemetry and application integrations should read this API
instead of adding framework state to rendered DOM elements.

### Renderer binding contract

Keep actor declarations renderer-independent. The rendered component owns the
mapping because it knows the element type and visual meaning. Its root element
uses `LushView.actor_bindings/2`, which emits `data-lush-actor` and a
`data-lush-bindings` map from actor attribute names to DOM attribute names.
Omitting the mapping binds each actor attribute to a DOM attribute with the same
name. The mapping is one-to-one, contains only attributes declared on that
actor, and a component element binds exactly one actor. The mapped DOM
attributes must be present in the server-rendered element with values from the
actor assign; these values provide the initial presentation before the hook
mounts.

The mounted LiveView hook finds bound elements within its own LiveView root.
Actor names are scoped to that view, so another view can use the same actor
name without sharing state. For each binding, the renderer reads the actor's
current logical presentation from the browser actor runtime and writes its
finite numeric value as a DOM attribute string. The DOM is output only: a
rendered attribute never feeds back into actor state. Multiple elements bound
to the same actor receive the same values; unmapped elements and attributes are
left alone. An application callback such as `onActorState` is not required for
rendering.

On an accepted server sample or local control update, render the affected actor
immediately, then use `requestAnimationFrame` while any mapped actor attribute
has a nonzero current rate. Each frame samples the logical actor runtime at
that frame's time, applies the mapped values, and stops scheduling when its
mapped rates are all zero. A disconnected or removed element is ignored. On a
LiveView patch, preserve the current presentation for bindings whose actor and
mapping are unchanged, then refresh the renderer after the patch. If the actor
or mapping changes, render the newly bound actor state instead of carrying the
old presentation across. Destroying the LiveView hook cancels pending frames
and removes that view's public actor state.

### Browser action-course execution contract

The browser executes the serialized `course` in an actor snapshot; it does not
wait for another server sample to move through the course. The wire definition
contains `id`, `started_at`, `origin`, `repeat`, and the ordered `steps`,
including each action's factor entries, options, and each step's completion
policy. It uses the same milliseconds, named attributes, factor derivation,
target-at-action-start rule, boundaries, and step completion semantics as the
server runtime.

When a course first arrives or its `id` changes, the browser installs that
definition and initializes its cursor from the course origin. The course `id`
is its identity; the producer must assign a new ID whenever the behavior
changes. Repeated snapshots with the same course ID are redundant: the browser
ignores their values and rates and does not reconcile them. The server should
not publish a LiveView patch for timer-only progress within an unchanged
course. It may sample its own cursor lazily when server code needs current
values, and publishes a new snapshot when the course or actor state changes.
Using the server clock estimate when available, the browser catches the course
up to its current time immediately, then advances from its latest logical
values and saved step cursor on each animation frame.
Before a clock estimate is available, it begins from the course phase at the
snapshot's server sample time and keeps rendering; later clock estimates can
advance it to the current server time.

Repeated snapshots with the same course ID do not reach reconciliation.
Installing a new course replaces the old cursor immediately; course identity
alone does not snap actor values. The configured reconciliation policy decides
whether that changed-course sample preserves or corrects the client's current
values. After a correction, the browser keeps the course cursor, resolved
action factors, and elapsed step time, and continues the active action from the
corrected values. When no course is active, the browser advances actor values
from the latest sampled change rates as before.

## Migration and verification

1. Add configuration parsing and validation for actors, attributes, vectors,
   controls, and explicit binding types.
2. Publish actor values and reserved metadata in the configurable assign.
   Component prop spreading is supported, but it does not bind DOM updates.
3. Generalize the shared server and browser runtimes from two-coordinate
   movement to named numeric attributes and vector bindings.
4. Add control bindings and availability, preserving partial vector input and
   enforcing matching normalization on both sides.
5. Connect initial and replacement courses to named attributes and boundaries.
   Implemented: steps contain one or concurrent actions, two distinct factor
   categories derive the third, replacement courses start from current logical values,
   and action boundary policy controls how blocked progress completes. Active
   course metadata is published with actor samples.
6. Implement the library-owned renderer and browser course execution described
   above: server-rendered initial values, view-scoped bindings, local multi-step
   course execution, animation-frame presentation, LiveView patch preservation,
   reconciliation, rebinding, and hook teardown.
7. Migrate the keyboard and cyclic demos to the new declarations and remove
   their obsolete target-specific configuration.
8. Test configuration failures, server/browser calculation parity, boundaries,
   reconciliation, course replacement, control availability, component prop
   spreading, renderer bindings, and patch preservation. Exercise the demos
   with latency and jitter.
9. Compare the previous implementation and demos with the migrated behavior to
   identify anything not carried over. Report each gap with its previous
   behavior, current behavior, and supporting evidence for the user to review.
   Do not implement or restore the identified behavior without the user's
   permission.
10. Remove all the old API

Define compatibility and removal of the current target API as part of the
migration. Any temporary compatibility layer should have an explicit removal
plan rather than silently maintaining two behavior contracts.
