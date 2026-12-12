# Temporal attribute rendering

LushView bundles a small renderer for numeric DOM attributes. An element
opts in with `phx-interpolate="cx cy"`; timestamped snapshots can also use
`phx-temporal-time`, `phx-temporal-buffer`, and `phx-extrapolate`.

```heex
<circle
  cx={"#{@x}"}
  cy={"#{@y}"}
  phx-interpolate="cx cy"
  phx-temporal-time={@sampled_at_ms}
  phx-temporal-buffer="80"
  phx-extrapolate="cx cy"
  phx-extrapolate-with="data-velocity-x-px-per-second data-velocity-y-px-per-second"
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

`phx-extrapolate-with` pairs each extrapolated attribute with one scalar
velocity attribute in declaration order. When omitted, the renderer estimates
velocity from the latest two timestamped samples. Un-timestamped changes use
arrival-based interpolation via `phx-temporal-duration` (default 150 ms).
Scalar values declared in `phx-temporal-bounds` are clamped to their interval
after extrapolation and visual correction. `MotionVector.advance_bounded_px/5`
projects a position linearly, clamps it to the supplied limits, and preserves
the supplied velocity.

For timestamped elements, the browser estimates a server clock offset from
sample arrivals and renders behind that estimate by `phx-temporal-buffer`
(default 80 ms). Explicit vector
extrapolation is capped by `phx-temporal-max-extrapolation` (default 100 ms).
No clock synchronization protocol is implied: the offset is a
per-element minimum-arrival estimate.

`phx-reconcile="cx cy"` adds a temporary visual offset when a new snapshot is
close to the current presentation. The offset decays over
`phx-reconcile-duration` (default 150 ms); discrepancies larger
than `phx-reconcile-snap-threshold` (default 5 px) snap to the timeline. This
is visual continuity, not input replay or simulation reconciliation.

Scalar scene limits can be declared with `phx-temporal-bounds="cx:40:360"`.
Bounds apply after visual correction, ensuring correction cannot move that
scalar outside its declared interval. Attributes must contain finite numeric
tuples of matching width; unsupported values remain under normal LiveView
patching.

The callback is installed through LiveView's `dom.onBeforeElUpdated`. It
preserves the current presentation value on the target before patching, so
LiveView's own rendered state remains authoritative. This callback only sees
elements visited by the patch path and checks that the source element is
connected. Reconnects, keyed reorders, nested view ownership, and custom
renderer behavior require application-specific testing before broad adoption.

The SVG demo is fixed at 400 by 300 CSS pixels with an equal viewBox, so each
SVG coordinate is one CSS pixel. Narrow windows scroll horizontally instead
of scaling the coordinate system. The demo server and browser both clamp the
ball's position to its configured limits while retaining its velocity there.

## Client-responsive mode (opt-in)

`phx-reconcile-mode="client-responsive"` enables a local-prediction handoff for
an element that declares timestamped positions, velocities, and reconciliation.
The renderer's default mode is unchanged. The ball demo opts in through
`BallCanvas`; other elements stay on the ordinary server-sample timeline unless
they set this attribute.

The mode defaults to a 0 ms presentation buffer, a 350 ms correction duration,
a 1500 ms local-preview limit, and a 500 ms snap window. Values remain
configurable on the element:

- `phx-temporal-buffer` is milliseconds. The demo sets it to `0` so it follows
the current course without the ordinary 80 ms display delay.
- `phx-reconcile-duration` is milliseconds. It controls
correction when a course ends or changes.
- `phx-reconcile-preview-limit` is milliseconds. It bounds
local projection while a request waits for a matching render. Declared
`phx-temporal-bounds` also clamp every preview frame.
- `phx-reconcile-snap-window-ms` is milliseconds. In this
mode, the default snap distance is the greater of 20 px and the larger of the
previous or incoming speed multiplied by this window. Speeds use px/s, so the
result is pixels. `phx-reconcile-snap-threshold` can override that distance in
pixels. The demo uses a 1500 ms window; at 180 px/s this gives a 270 px default
threshold.

A target's `data-lush-action-id` identifies its current motion course. The
browser keeps an accepted action preview until a patched target carries the
matching request ID, then continues advancing that same predicted course across
ordinary server samples. It compares the client prediction with the server
course projected from each timestamp. Samples within the configured snap
distance do not restart or pull the client course. A gap over the threshold
restarts prediction from the server course. A zero-velocity stop invalidates
the moving course. The action request includes the target's current rendered
position and configured snap window. The LiveView callback can move its state to
that reported position when it is within tolerance; when the report is outside
tolerance, the server keeps its position and the renderer corrects the client
toward it. Corrections keep their original deadline when more samples arrive,
so frequent updates do not extend them indefinitely.

The target declares its reconciliation mode and snap window. In
`:client_responsive` mode, `LushView.LushActions` resolves the accepted
callback's server position against the validated client-reported position,
using the velocity before and after the action. The library updates the
LiveView's `:x` and `:y` assigns when present, or the two assign names selected
by `position_assigns` in that target's `:action_targets` entry. The same
resolved position is returned to the renderer, so the browser and server begin
from one result.

The server remains responsible for validating actions. The library accepts the
reported position only within the time-derived tolerance; otherwise it keeps
the server position and the renderer corrects the client. The LushActions
LiveView hook synchronizes a monotonic server clock
while a view is mounted. It samples every 500 ms for five seconds, then every 30
seconds, and uses the shortest round trip from the past five minutes after at
least two replies. Rendering and actions continue using the arrival estimate
while the exchange runs. It restarts the exchange after reconnecting. Each hook
keeps its own estimate. Once synchronized, responsive samples are projected from
their server timestamp to estimated current server time, including time in
transit. Before the first valid reply, they retain the renderer's per-element
arrival estimate. Other timestamped modes continue using that arrival estimate.
If a preview exceeds its time limit, it holds at the position reached by the
shared pixel motion calculation until a matching sample, rejection, or timeout
resolves it.

The deterministic browser harness verifies shared vector fixtures, bounded
prediction, a 400 ms delayed start, same-course samples, an accepted
stop, repeated stop samples through the original 350 ms correction deadline,
rejected-stop resumption, and a 622 px divergence that exceeds the 270 px
configured threshold and snaps. These checks exercise timestamp projection and
handoff math; they do not model an actual network or browser frame scheduler.
