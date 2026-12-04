# Video encoder synchronization checkpoints

`createVideoEncoderSync<T>` is now exported from `@edge-ffmpeg/avformat`. It
provides bounded compressed runs for CFR, VSCFR, VFR and passthrough timing and
can snapshot its implemented decision state with a versioned payload codec.

```typescript
import {createVideoEncoderSync} from '@edge-ffmpeg/avformat';
const grayPixels = new Uint8Array(16);
const codec = {
  id: 'raw-gray-4x4-v1',
  encode: (bytes: Uint8Array) => bytes,
  decode: (bytes: Uint8Array) => {
    if (bytes.length !== 16) throw new RangeError('Invalid retained frame');
    return bytes.slice();
  },
};
const options = {mode: 'cfr' as const, timeBase: {num: 1n, den: 25n}};
const sync = createVideoEncoderSync<Uint8Array>(options);
const runs = sync.push({
  payload: grayPixels,
  pts: {value: 3n, timeBase: {num: 1n, den: 25n}}, duration: 1n,
});
// Materialize/record runs together with the decision state in one committed unit.
const state = sync.checkpoint({codec, maxStateBytes: 16});
const next = createVideoEncoderSync<Uint8Array>(options);
next.restore(state, {
  codec, maxStateBytes: 16,
  expectedInputFrames: sync.inputFrames,
  expectedFrameNumber: sync.frameNumber,
});
```

The retained payload is the **last received** frame, which can differ from the
last emitted frame after dropping. A later gap can duplicate that retained
frame. The three previous-copy history entries also control median EOF copies.
Snapshots preserve payload, its converted duration, next PTS, total emitted
frames, total received frames, history, dropped status and closed status.
Configuration binds synchronization mode, the exact declared target rational,
start offset and duplication budget. Equivalent but differently declared
rationals do not share checkpoint identity. Each incoming frame can have its own
source time base; the retained duration has already been converted to the target
clock. Use each returned run's firstPts/count/duration/timeBase when encoding;
payload metadata may still describe its source.

`inputFrames` counts pushes, including dropped frames. `frameNumber` counts
emitted copies. Neither is an output byte position. Restoring with the caller's
expected counters checks them before invoking the payload decoder. The outer
Core checkpoint must still bind input, graph, job, code/profile and SHA-256.
This component codec is not an authenticated job journal.

The wire format has a little-endian uint32 canonical JSON header length, a
bounded header and payload bytes. Version 1 / implementation
`native-default-sync-v1` bind the codec's id and configuration. Signed timestamp
and output counters use the implementation's supported signed64 domain; the
received counter is uint64. Canonical decimals, exact fields/order, state
invariants, payload length, checksum and resource limits are checked. A 32-bit
framecrc checksum with seed zero detects accidental payload corruption; it does
not replace the enclosing cryptographic digest. Oversized wire data is refused
before copying or codec callbacks, even with a looser maxCheckpointBytes policy.

`maxStateBytes` bounds encoded retained payload bytes (0 through 64 MiB).
`maxCheckpointBytes` bounds the entire wire record.
`videoEncoderSyncCheckpointBytes(maxStateBytes)` returns the conservative complete
wire bound, including the maximum 4 KiB header. Codecs are trusted application
code: decoding must independently bound decoded allocations and return portable
payloads. Do not serialize resource handles, external leases or closures. Budget
encoded bytes, wire copies, decoded pixels and surrounding queues together;
this helper does not measure total isolate heap or guarantee a 128 MiB process.

Encoding output is copied, and restore owns input storage before codec/signal
callbacks. Payloads remain borrowed immutable values while the synchronizer or
returned runs retain them. `dispose` clears the synchronizer's reference, and
does not release a caller's external resources or invalidate returned runs.

Snapshot/restore callbacks run under a reentrancy lock. Busy, failed or disposed
instances refuse mutation/checkpointing. An interrupted push/finish poisons the
live state instead of allowing a partially changed decision to be saved. Snapshot
or restore failure leaves a healthy source/pristine target available for retry.
Only a fresh instance can restore. Empty/fresh and closed snapshots are supported;
closed finish is idempotent, and the all-dropped EOF flag is retained.

A decision checkpoint is valid only when the owner also records its returned
runs. Persist state and output in the same journal revision. If a large run is
only partly drained, its payload/count/cursor needs separate durable state before
resuming; this codec does not automatically save a caller's pending output queue.
It does not yet make `VideoCheckpointPipeline` or arbitrary `FFmpeg.exec` output
synchronization resumable. That integration remains required.

Verification under `.build/encoder-sync-checkpoint` includes:

- A development oracle extracts adjust_frame_pts_to_encoder_tb, median3 and
  video_sync_process verbatim from the fixed FFmpeg Git object and links the
  pinned libavutil archive. Its adapter models compressed frame selection from
  fg_output_frame with zero frame flags. Provenance records exact source,
  library, binary, compiler and reference hashes. Production imports no Native
  executable. See packages/avformat/NOTICE-VIDEO-SYNC.
- 1,776 Native kernel sequences per Node and workerd/R2 runtime cover all four
  modes, fixed/fractional/millisecond clocks, repeated/backward/negative PTS,
  variable durations, start offsets, excessive-duplication skips, million-copy
  compressed runs and source clocks changing between inputs. The kernel matrix
  has 7,320 restoration boundaries per runtime. Node restores after every push
  and after EOF; R2 restores every stored prefix, including fresh state, after
  replacing the entire runtime. Full retained payload bytes are checked.
- 64 complete Native rawvideo/framecrc files compare the resumed synchronizer,
  including initial shifts, duplicate/drop schedules, EOF copies and two target
  rates. These are additional CLI-level checks on the adapter's timing model.
- Twelve R2 fault controls prevent publication/staging residue after identity,
  prefix size/content, state digest/checksum, configuration, position, budget,
  cancellation, writer and source generation failures. Six units cover owned
  state, canonical/atomic restore, wire/payload budgets, reentrant callbacks,
  partial mutation poisoning, empty/closed and all-dropped state.

The comparison covers the existing default timing policy and raw payload
selection. Native keyframe propagation, diagnostic counters, non-default drop
thresholds, complete codec/graph state and production resource behavior remain
outside this scoped evidence. The canonical capability manifest remains partial.

The bounded raw/PBM checkpoint pipeline now persists partially drained runs and
unread producer packets together with this component. See
[video-sync-pipeline.md](video-sync-pipeline.md) for its scope and evidence;
remaining general encoder and graph integration limitations still apply.
