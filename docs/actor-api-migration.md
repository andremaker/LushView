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
        direction: [:x, :y]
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
- Vectors are nonempty named groups of distinct actor attributes. A vector can
  be reused by multiple controls or server behaviors. Attribute and vector
  names occupy separate namespaces.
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
uses milliseconds. A target is interpreted from the attribute value when its
action starts. At the end of the last step, `repeat: true` starts step 1 again
from the attributes' current values; otherwise the course holds the final
values.

`step(actions, completion: :all | :any)` determines when the next step starts.
Actions still in progress are cancelled when the step advances. `on_boundary`
is an action option: `:clamp` (the default) continues the timeline while the
value is constrained, and `:stop_action` ends that action when the boundary
blocks it.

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

The configured reconciliation mode governs synchronization. In the
client-responsive mode, the client predicts immediately, compares its logical
state with the server state projected using the server's sample timestamp, and
snaps only when divergence exceeds the configured threshold. Within tolerance,
the server pursues the client target at the applicable base rate. Pursuit
applies regardless of whether either side is currently moving, and proceeds
toward the target even when the server is ahead.

Reconcile attributes together only when they belong to the same declared
vector. Assess each vector independently using the resultant magnitude of its
divergence, as agreed for the existing reconciliation mode. Avoid grouping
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

Keep actor declarations renderer-independent. Put renderer mappings on the
rendered component instance, where the element type and visual meaning are
known. `LushView.actor_bindings/2` identifies the actor and maps each named
actor attribute to an element attribute. It supports server rendered initial
values and routes browser actor values to the same bindings without
application-supplied `onActorState` DOM callbacks.

The library renderer presents local updates through `requestAnimationFrame`
and preserves the current presentation value during LiveView patches. Multiple
bound elements share the actor's logical runtime and receive the same values.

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
   course metadata is published with actor samples. Browser rendering of those
   courses remains future work.
6. Implement the library-owned renderer binding described above, including
   server-rendered initial values, browser presentation, animation-frame
   updates, and LiveView patch preservation.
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
