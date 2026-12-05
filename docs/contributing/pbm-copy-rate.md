# PBM streamcopy rate and clock options

PBM streamcopy keeps demux timestamps separate from the output stream clock.
An explicit output -r selects the output clock; otherwise a matching input -r
supplies it, with the demux clock as fallback. Typed input rate dictionary
selection and single-video stream matching follow the shared Native precedence.
Packets rescale timestamps and duration into the selected clock without frame
duplication or dropping. Positive packet durations retain at least one output
tick in the characterized framecrc path.

The pinned streamcopy path ignores fps_mode and enc_time_base strings without
evaluating them, including strings rejected by a decoded/encoded path. fpsmax
is parsed but does not synchronize copy packets. Simultaneous effective output
-r and -fpsmax is rejected with Native status 234. Nonmatching stream options
and overwritten string values do not affect the selected video stream.

Invalid PBM demux/forced input rates return status 234 before virtual input or
output acquisition. This applies to both decoded PBM and streamcopy paths.
Existing decoded-path validation of output synchronization/encoder clocks is
preserved. The previous streamcopy-rate refusal control is explicitly migrated
to a contradictory-output-clock preflight control; other contract objects remain.

Scoped verification covers 3,632 Native file/status comparisons each on Node
and actual local workerd/R2, six publication faults and 38 prepared comparison
tests. Input errors and overridden values have separate zero-I/O controls.
The cumulative implementation passes 3,109 unit cases (11 platform cases not
applicable), type checking and lint. Prior PBM timing oracle comparisons also
retain their separate scope. Full project, production Cloudflare, broader
malformed media/options and exact diagnostic rendering remain unverified.

The cumulative source also passes 315 existing regression tests in 16
differential/Workers files, with no failures or skips. The isolated harness
redirects both package and relative imports to the same candidate modules.

Automatic PBM signature detection now preserves the original unknown-format
provenance. In this route, input `-r` only supplies a matching decoder/mux rate;
it does not override the demux frame-rate dictionary. Generic `-framerate` still
applies to the detected demuxer. Ignored input selectors do not parse their rate
values after automatic probing, whereas a known demuxer still receives typed
rate dictionary overrides independently of selector matching. Tests compare all
three input routes with Native across option orders, copy/decode outputs, seeks,
input durations, timestamp flags and encoder demux/filter timebases in Node,
workerd/R2 and the actual Node launcher.
