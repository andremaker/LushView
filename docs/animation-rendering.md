# Animation attribute rendering

LushView bundles a small renderer for numeric DOM attributes. An element
opts in with `lush-interpolate="cx cy"`; timestamped snapshots can also use
`data-lush-timestamp`, `lush-buffer`, and `lush-extrapolate`.

```heex
<circle
  cx={"#{@x}"}
  cy={"#{@y}"}
  lush-interpolate="cx cy"
  data-lush-timestamp={@sampled_at_ms}
  lush-buffer="80"
  lush-extrapolate="cx cy"
  lush-extrapolate-with="data-velocity-x-px-per-second data-velocity-y-px-per-second"
  data-velocity-x-px-per-second={@velocity_x_px_per_second}
  data-velocity-y-px-per-second={@velocity_y_px_per_second}
/>
```

Positions and bounds are CSS/SVG pixels, velocities are pixels per second, and
timestamps, buffers, and durations are milliseconds. Projection clamps the
elapsed interval and applies the same operation order in Elixir and JavaScript:

```text
elapsed_ms = min(max(elapsed_ms, 0), maximum_ms)
elapsed_seconds = elapsed_ms / 1000
position_px = origin_px + velocity_px_per_second * elapsed_seconds
```

`lush-extrapolate-with` pairs each extrapolated attribute with one scalar
velocity attribute in declaration order. When omitted, the renderer estimates
velocity from the latest two timestamped samples. Un-timestamped changes use
arrival-based interpolation via `lush-duration` (default 150 ms).
Scalar values declared in `lush-bounds` are clamped to their interval
after extrapolation and visual correction. `MotionVector.advance_bounded_px/5`
projects a position linearly, clamps it to the supplied limits, and preserves
the supplied velocity.

For timestamped elements, the browser estimates a server clock offset from
sample arrivals and renders behind that estimate by `lush-buffer`
(default 80 ms). Explicit vector
extrapolation is capped by `lush-max-extrapolation` (default 100 ms).
No clock synchronization protocol is implied: the offset is a
per-element minimum-arrival estimate.

`lush-reconcile="cx cy"` adds a temporary visual offset when a new snapshot is
close to the current presentation. The offset decays over
`lush-reconcile-duration` (default 150 ms); discrepancies larger
than `lush-reconcile-snap-threshold` (default 5 px) snap to the timeline. This
is visual continuity, not input replay or simulation reconciliation.

Scalar scene limits can be declared with `lush-bounds="cx:40:360"`.
Bounds apply after visual correction, ensuring correction cannot move that
scalar outside its declared interval. Attributes must contain finite numeric
tuples of matching width; unsupported values remain under normal LiveView
patching.

In client-responsive policy, the action and position reports include the limits
from `lush-bounds` in the same coordinate order as `lush-extrapolate`. Server
pursuit validates and applies those limits to its own position and projected
target, and clears velocity components that point outward at a limit. No
separate server-side copy of the element bounds is needed.

The callback is installed through LiveView's `dom.onBeforeElUpdated`. It
preserves the current presentation value on the target before patching, so
LiveView's own rendered state remains authoritative. This callback only sees
elements visited by the patch path and checks that the source element is
connected. Reconnects, keyed reorders, nested view ownership, and custom
renderer behavior require application-specific testing before broad adoption.

Declare `lush-bounds` on an element to constrain its rendered coordinates.
Client-responsive movement reports those limits to the server so its pursuit
also stays within the same bounds.

## Client-responsive policy (opt-in)

`lush-reconcile-policy="client-responsive"` enables a local-prediction handoff for
an element that declares timestamped positions, velocities, and reconciliation.
The renderer's default mode is unchanged. Elements stay on the ordinary
server-sample timeline unless they set this attribute.

The policy defaults to a 0 ms presentation buffer, a 350 ms correction duration,
a 1500 ms local-preview limit, and a 500 ms snap window. Values remain
configurable on the element:

- `lush-buffer` is milliseconds. Set it to `0` to follow the current action course
without the ordinary 80 ms display delay.
- `lush-reconcile-duration` is milliseconds. It controls
correction when an action course ends or changes.
- `lush-reconcile-preview-limit` is milliseconds. It bounds
local projection while a request waits for a matching render. Declared
`lush-bounds` also clamp every preview frame.
- Set `lush-base-speed` to the configured normal speed in pixels per second.
  Set the same `base_speed` on the server action target. Pursuit uses this
  speed and the browser multiplies it by the snap window in seconds.
  Current velocity can change with input, including dropping to zero on release.
- Client-responsive server targets require a positive `base_speed`. Keyboard
  movement also requires the matching positive `data-key-speed` value (or an
  explicit `speed` option passed to the keyboard hook); there is no implicit
  client speed default.
- `lush-reconcile-snap-window-ms` is milliseconds. In this
policy, the default snap distance for a vector is its largest configured
attribute `change_rate_base` multiplied by this window. Rates use px/s, so the
result is pixels. `lush-reconcile-snap-threshold` can override that distance in
pixels. With the default 500 ms window and a base rate of 180 px/s, the default
threshold is 90 px.

A target's `data-lush-action-id` acknowledges an action request; it does not
transfer position ownership. The browser keeps a logical position and velocity
separate from the rendered attributes. It compares the current client action
position with the server action course projected from each timestamp to the
estimated current server time, regardless of whether a sample's action ID
matches, is old, or is missing. Samples within the configured snap distance do
not restart or pull the client action course. A gap over the threshold updates
the client position to the timestamp-projected server position; the action ID
itself never causes a snap. Stop samples keep the stopped logical
position until the same threshold is exceeded. An explicit rejected action
restores the previous client position. A preview timeout or preview limit holds
the current position and ends local velocity; matching IDs acknowledge a
request without extending that deadline. These client-side divergence checks
are the only snap decisions; the server does not send a position correction.

## Future action course contract

An action course may carry a `forced` flag. When the client receives a forced action course,
it invalidates the previous logical action course regardless of the reconciliation
threshold and adopts the new action course. When the server rejects an input, it sends
a new action course with the `forced` flag, invalidating the action course created from that
input. Action course invalidation and position
reconciliation are separate decisions: the forced flag does not itself require
a position snap. Ordinary action course identifiers alone do not force invalidation or
a snap.

This behavior is a specification for the future action course implementation. The
current action handler and renderer do not implement the `forced` flag.

The action request includes the target's current logical position, its client
timestamp, a server-clock projection when synchronized, and an estimated
one-way transit time as fallback. `LushView.LushActions` validates the
position and timing metadata, then projects the client position through the
transit interval using the accepted velocity. In `:client_responsive` policy,
this projected logical position becomes the server pursuit target. The library advances the configured server
position assigns toward that target on server time at the accepted movement
speed; a stop uses the prior movement speed while leaving the reported endpoint
unprojected. Each tick updates the stored action-state position and server
timestamp. It does not replace the current server position with the endpoint or
send the target back as a correction. The time window controls the
client's divergence threshold; it does not reject the server's pursuit target.
Applications remain responsible for action and velocity validation. The
library owns the configured position assigns while a pursuit is active, so
application motion handlers should not write those same assigns concurrently.

The target declares its reconciliation policy and snap window. In
`:client_responsive` policy, `LushView.LushActions` uses the validated
client logical position and estimates where it has advanced by action arrival,
using the accepted velocity and transit-time metadata. The library advances the
LiveView's `:x` and `:y` assigns when present, or the two assign names selected
by `position_assigns` in that target's `:action_targets` entry, toward the
projected position over subsequent server ticks. A target can set
`timestamp_assign` in `:action_targets` to update its rendered sample timestamp
on those ticks; the library also records the server timestamp in its action
state.

The server remains responsible for validating actions and velocities. The
LushActions LiveView hook synchronizes a monotonic server clock while a view
is mounted. It samples every 500 ms for five seconds, then every 30
seconds, and uses the shortest round trip from the past five minutes after at
least two replies. Rendering and actions continue using the arrival estimate
while the exchange runs. It restarts the exchange after reconnecting. Each hook
keeps its own estimate. Once synchronized, responsive samples are projected from
their server timestamp to estimated current server time, including time in
transit. Before the first valid reply, they retain the renderer's per-element
arrival estimate. Other timestamped policies continue using that arrival estimate.
If a preview exceeds its time limit, it holds at the position reached by the
shared pixel motion calculation until a matching sample, rejection, or timeout
resolves it.

The deterministic browser harness verifies shared vector fixtures, bounded
prediction, a 400 ms delayed start, samples from the same action course, an accepted
stop, repeated stop samples through the original 350 ms correction deadline,
rejected-stop resumption, and a 622 px divergence that exceeds the 270 px
configured threshold and snaps. These checks exercise timestamp projection and
handoff math; they do not model an actual network or browser frame scheduler.

Pursuit uses the direction from the server position to the client target, even
when the server is ahead or either input velocity is zero. The client compares
a stationary position against the same threshold, including while awaiting a
stop acknowledgement.
