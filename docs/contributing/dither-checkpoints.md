# Frame-boundary pixel dither checkpoints

The explicit PixelDitherState API can snapshot and restore the three signed32
error rows used by default low-color output. Snapshots require a completed frame;
busy, failed, disposed and uninitialized states are refused. An interrupted
render poisons its state. Incompatible geometry, pixel formats, arithmetic or
numeric color metadata cannot be attached to an already initialized state.
Snapshotting locks the state against reentrant mutation. Restores own their
input snapshot and error rows; neither serialized bytes nor caller callbacks can
mutate a restored state indirectly.

Use pixelDitherConfiguration to describe the expected numeric scaler. Then pass
the restored state as ditherState to conversion or default bicubic resize:

```ts
const limits = {maxStateBytes: 1024 * 1024, maxCheckpointBytes: 1024 * 1024};
const target = {width: 7, height: 11, pixelFormat: 'rgb8'};
const expected = pixelDitherConfiguration(firstFrame, target, 'scalar');
const state = createPixelDitherState(target.width, limits);
const first = resizeVideoFrame(firstFrame, target.width, target.height, {
  ...limits, maxFrameBytes: 1024 * 1024,
  outputPixelFormat: target.pixelFormat, arithmetic: 'scalar', ditherState: state,
});
const bytes = serializePixelDitherState(state, limits);
// Store bytes and committed output under the execution checkpoint contract.
disposePixelDitherState(state);
const restored = restorePixelDitherState(bytes, expected, {...limits, expectedFrames: 1n});
// Continue with the next input frame and ditherState: restored.
```

pixelDitherStateFrames reports completed frames as bigint. The codec binds a
canonical numeric configuration and uint64 frame count, not a source cursor,
job identity or atomic output transaction. The caller must use the Core execution
envelope to validate job/input/graph/implementation and committed output position,
and cryptographically verify the stored component blob before restoration.
expectedFrames optionally binds the component position to that caller contract.

Wire version 1 is four-byte little-endian JSON-header length, canonical UTF-8
metadata and three little-endian signed32 rows of width+3 elements. Metadata
contains kind/implementation/configuration/frame-count and an Adler32 checksum.
Lengths, budgets, exact fields, canonical spelling, configuration, count and two
zero sentinels per row are checked before publishing a restored state. The checksum
catches accidental corruption; it does not authenticate hostile blobs. Signed32
residuals are retained without byte clipping: long saturated white sequences can
produce residuals above 255. maxStateBytes bounds error-row payload, while
maxCheckpointBytes bounds the encoded snapshot. Aggregate resident budgeting must
also include live state, owned checkpoint copies, frames and coefficient tables.

Scoped tests compare 260 pinned Native four-frame commands per Node and
workerd/R2 runtime, with restoration after frame 1, 2 or 3 (780 continuation
variants per runtime). Sixteen source formats, four targets, scalar/selected-host
arithmetic, ED/Bayer paths and saturated-white boundary cases are covered. A fresh
Worker instance loads every state from persisted R2 after disposal of the first
instance. Core envelopes, SHA-256 state/prefix references, prefix sizes, exact clocks
and final input-generation fences are exercised. Twelve fault cases reject
identity/prefix-size/prefix-content/digest/checksum/configuration/position/budget/cancellation/write/
input-change/input-replacement failures with no final output or staging residue.

This component codec does not export the private state of an existing CLI or
graph execution. Automatic graph/context checkpoint export, complete stateful-node
metadata, generic transactional WorkUnit orchestration, arbitrary dithering/color
profiles and measured production conformance remain open. Existing distributed
planning keeps connected stateful/temporal components intact; this test harness
is not a certification of general distributed video execution.

The numeric implementation tag is now default-low-color-v2. It retains wire
version 1 but rejects v1 implementation blobs after the corrected gray full-range
and systematic-input handling. Fixed linear plans and initialized resize contexts
now export their private state; see linear-video-checkpoints.md. General CLI,
nonlinear/temporal graph and orchestration integration remain incomplete.
