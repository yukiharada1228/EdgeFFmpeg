# Resumable fixed linear video pipeline

`createVideoCheckpointPipeline(config, input)` in `@edge-ffmpeg/avformat` connects
ranged rawvideo decoding, a fixed linear `VideoFilterPlan`, rawvideo/PBM encoding
and raw/image2pipe/framecrc output to the generic media checkpoint runner. It is
structurally a `MediaCheckpointComponent`, without importing Cloudflare APIs or
journal logic into the media engine. `inspectVideoCheckpointPipeline` runs the
same preflight without reading the input.

```typescript
const pipeline = createVideoCheckpointPipeline({
  width: 9, height: 9,
  inputPixelFormat: 'gray', outputPixelFormat: 'rgb8',
  frameRate: '30000/1001',
  filter: 'scale=7:11', arithmetic: 'scalar',
  codec: 'rawvideo', format: 'framecrc', bitexact: true,
  unitFrames: 2,
  limits: {
    maxFrameBytes: 1048576, maxStateBytes: 1048576,
    maxReadBytes: 31, maxUnitBytes: 65536, maxUnits: 256,
    maxCheckpointBytes: 65536, maxResidentBytes: 33554432,
  },
}, pinnedInput);
```

Input must be finite, nonempty and contain complete tightly packed raw frames.
PBM encoding requires `monow` output. Width, height and frame rate are fixed;
By default PTS/DTS are the zero-based frame index with the inverse frame-rate
time base. The optional timeline binds physical selection, output preroll and
output origin; see video-checkpoint-time.md. The filter must support fixed linear checkpointing. Temporal/nonlinear
operators, arbitrary compressed input and general CLI argument planning need
further integration. The scoped video-checkpoint-command.md planner now resolves
supported rawvideo argv into this config, including optional output sizing. This factory does not automatically make every `FFmpeg.exec`
command resumable.

Each unit processes at most `unitFrames` complete frames, performs bounded range
reads, preserves each scaler's private error-diffusion state and produces one
owned output chunk. Framecrc emits its header only in the first unit, including
or omitting the pinned reference software string according to `bitexact`. PBM
packets retain their per-image P4 headers. No final header rewrite is needed for
these output formats.

The preflight reports frame/unit counts, maximum unit bytes, serialized state
bytes, total output bytes, typed filter state and a conservative typed-payload
resident bound. The complete pipeline snapshot includes the nested filter state.
`VideoFilterPlan.maxCheckpointBytes` and `pixelDitherCheckpointBytes` account for
maximum counter/checksum spellings as well as payloads. Limits are checked before
source I/O. At most 256 journal revisions are supported; a larger job needs a
larger `unitFrames` or a planner that divides it into additional WorkUnits. The
resident estimate covers owned typed payloads with a fixed 64 KiB allowance;
it is not a measurement or guarantee of total isolate heap, engine or provider
memory use. Production resource measurements remain required by the design.

The input adapter must enforce the pinned source generation on **every read**.
The component calls `probeRead` when available, otherwise a one-byte ranged read,
at creation/restoration and after processing a unit. Those boundary checks do not
replace the adapter's per-read generation checks. The factory captures read
methods and owns its immutable canonical config. The supplied input size cannot
change during the job.

`serialize` accepts only complete unit boundaries. The versioned little-endian
length-prefixed canonical JSON header binds the complete config, input size,
received frames, output bytes, unit count, terminal flag and nested state length.
Restore verifies the header, derived counters and journal position before I/O,
then atomically restores a fresh filter plan. Nested dither implementation remains
`default-low-color-v2`. A processing failure poisons the live state: recovery
uses the last committed snapshot with a fresh component state. Foreign, busy,
disposed and failed states cannot be serialized or advanced. Snapshot input is
copied before callbacks; callers can release it after restore.

The outer Core execution envelope and content-addressed R2 storage must still
bind job/input generation/graph/implementation and SHA-256. The component wire
codec is not an authenticated job journal. Arithmetic profile and code/artifact
identity must be part of the registered implementation version and config; do not
reuse the same identity after changing numeric behavior.

For a Workflow component registry entry, bind the pipeline to a pinned `ReadHandle`
and return `{component: pipeline, filesystem, patches}`. Check
`pipeline.plan.unitBytes` and `pipeline.plan.stateBytes` against the workflow
policy's `maxObjectBytes` before executing any unit. The finalizer callback is:

```typescript
const patches = async ({state, bytes}, signal) => {
  await pipeline.validateFinal(state, bytes, signal);
  return [];
};
```

`validateFinal` verifies the terminal state and expected output length without
reading the original source. Once all input has been committed, finalization and
publication replay need only the journal's pinned state/output objects and the
verified destination. Deleting or replacing the original source after completion
therefore does not invalidate an already finished job. Processing an unfinished
job still requires the pinned generation.

`tests/workers/video-checkpoint-pipeline-fixture.ts` contains a complete registry,
R2 reader, filesystem and `MediaCheckpointWorkflow` subclass using the existing
SQLite coordinator. Its optional delay and dropped-ack coordinator are test-only
fault injection. The actual Workflows test replaces the entire Miniflare runtime
while retaining resource storage. As in the audio test, local Workflows requires
an explicit pause/resume after process restart to reactivate the persisted
instance; this is not evidence of production automatic wake-up behavior.

Evidence in `.build/video-pipeline` includes the fixed reference identity and
scoped source/result receipt. The Node matrix compares 984 complete five-frame
Native commands, with unit sizes 1/2/3 and restoration after every unit (2,952
continuation runs). It covers twenty raw source layouts, seven fixed chains,
raw/image2pipe/framecrc, selected host/scalar arithmetic, and three source layouts
for PBM encoding with bitexact/rate variations. The actual Workflow run compares
ten jobs, exercises stale ownership, a lost commit acknowledgement, persisted
runtime replacement, orphan collection, no-clobber conflicts and final replay
after input deletion. Two further jobs reject source replacement/cancellation
after a committed prefix; two reject incomplete input/resource bounds before
checkpoint creation. Eight unit tests exercise configuration, preflight,
canonical state, ownership, failure, locking, cancellation and terminal validation.
These scoped tests do not certify all formats, color profiles or production
Workers resource limits.
