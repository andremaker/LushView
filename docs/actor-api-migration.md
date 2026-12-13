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
component as `<.character {@lush.character} />`. Library metadata lives
under the reserved actor key `:__lush__`; document the fields consumers may
rely on and make component integration automatic. Components should not need
to declare library metadata solely to receive an actor. Verify how HEEx
spreading and component validation behave before finalizing that integration.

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

An actor may declare an `:initial_course`. The current action course can be
changed later by a server event or input behavior. Courses address named
attributes and obey their boundaries. Course identity identifies the active
behavior; a change of identity alone must not force a position snap. A forced
course can invalidate the previous course, while the reconciliation policy
decides position correction. Rejected inputs should result in invalidation via
a forced new course when that behavior is implemented. Control disabling and
course replacement are separate operations.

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
An adapter maps named values to HTML, SVG, or another renderer. A component
decides what the values mean visually. Server state and timestamps must be
available through LiveView change tracking without exposing unnamespaced
library-owned assigns.

## Migration and verification

1. Add configuration parsing and validation for actors, attributes, vectors,
   controls, and explicit binding types.
2. Publish actor values and reserved metadata in the configurable assign, with
   component spreading support.
3. Generalize the shared server and browser runtimes from two-coordinate
   movement to named numeric attributes and vector bindings.
4. Add control bindings and availability, preserving partial vector input and
   enforcing matching normalization on both sides.
5. Connect initial and replacement courses to named attributes and boundaries.
6. Migrate the keyboard and cyclic demos to the new declarations and remove
   their obsolete target-specific configuration.
7. Test configuration failures, server/browser calculation parity, boundaries,
   reconciliation, course replacement, control availability, and component
   rendering. Exercise the demos with latency and jitter.

Define compatibility and removal of the current target API as part of the
migration. Any temporary compatibility layer should have an explicit removal
plan rather than silently maintaining two behavior contracts.
