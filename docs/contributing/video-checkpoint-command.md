# Video CLI planning for checkpoint execution

`planVideoCheckpointCommand(argv, pinnedInput, options)` in
`@edge-ffmpeg/avformat` lowers a finite rawvideo command into the existing
resumable video component's canonical configuration. The result contains
normalized input/output paths, overwrite policy, component config and static
pipeline bounds. Planning performs no input reads or output writes.
`planParsedVideoCheckpointCommand` accepts an already parsed command and uses
the same implementation.

```typescript
import {
  planVideoCheckpointCommand,
  createVideoCheckpointPipeline,
} from '@edge-ffmpeg/avformat';

const plan = planVideoCheckpointCommand([
  '-f', 'rawvideo', '-s', '9x9', '-pix_fmt', 'gray',
  '-framerate', '30000/1001', '-i', '/input/source',
  '-vf', 'hflip', '-s:v', '7x11', '-pix_fmt:v', 'rgb8',
  '-c:v', 'rawvideo', '-bitexact', '-f', 'framecrc', '/output/result',
], pinnedInput, {
  unitFrames: 2,
  arithmetic: 'scalar',
  limits: {
    maxFrameBytes: 1048576, maxStateBytes: 1048576,
    maxReadBytes: 31, maxUnitBytes: 65536, maxUnits: 256,
    maxCheckpointBytes: 65536, maxResidentBytes: 33554432,
  },
});
const component = createVideoCheckpointPipeline(plan.config, pinnedInput);
```

The planner reuses the ordinary video backend's `resolveVideoCommandOptions`,
stream-specifier matcher, raw input dictionary precedence, video size/frame-rate
parsers and numeric-profile validation. Typed input `-s`, `-r` and `-pix_fmt`
override generic raw demux dictionary options even when their textual order is
reversed. Output options use the last matching stream assignment; an unmatched
video/audio option does not override the selected video stream. Numeric frame
limit syntax is still validated at ingestion, even for an unmatched stream.
The component's static limits are validated before filter compilation.

Supported execution is one declared rawvideo input and one rawvideo/PBM encoded
output with explicit rawvideo, image2pipe or framecrc muxing, a fixed linear
checkpointable graph, optional output sizing and supported pixel formats.
Omitted input format is not guessed. Input pixel format defaults to yuv420p;
input rate defaults to 25. Omitted filter becomes `null`. Omitted rawvideo output
pixel format is resolved by the graph; PBM selects monow. Explicit PBM pixel
formats must satisfy the encoder. Image2pipe's default MJPEG encoder remains
unsupported and therefore needs an explicit supported codec.

The optional immutable `config.outputSize` is passed to the existing graph's
output-size negotiation, preserving its automatic scaler registration order.
It is part of both pipeline and nested filter checkpoint identity. The additive
field leaves old snapshots without output sizing valid and does not change
numeric dither implementation v2 or previous graph wire encoding.

Explicit input `-r` uses the shared forced decoder clock. Raw stream-info probing
can infer a different encoder cadence when no decoder clock is forced; commands
that need that separate clock fail before execution with an unsupported-command
error. Input/output time ranges and frame limits now bind an optional processing
timeline, including output-trim filter history and empty selections; see
video-checkpoint-time.md. Streamcopy, output synchronization, complex/temporal
graphs and multiple files still require further checkpoint state integration. Unsupported options fail explicitly. This is a scoped command
planner, not automatic resumability for every `FFmpeg.exec` backend.

Absolute virtual paths are normalized and must differ. The planner rejects
relative/root/traversal paths, multiple selected maps, and conflicting `-y/-n`.
Default and `-n` use no-clobber finalization; `-y` selects overwrite. The caller
must map `plan.input` to the exact pinned reader/Workflow input and `plan.output`
to the output spec; supplying an unrelated reader is not a supported binding.
The Workflow identity must bind canonical config, pinned source and the
registered implementation, as described in video-checkpoint-pipeline.md. Pass
`plan.overwrite` to the output spec and compare plan unit/state bounds with the
journal's maxObjectBytes policy.

The test fixture accepts argv, resolves it against the source's R2 metadata,
verifies paths against the requested pinned input/output, stores canonical
config in the normal Workflow spec and executes the unchanged media runner.
There is no native FFmpeg dependency in production execution. Native is used
only as the verification oracle.

Scoped evidence under `.build/video-command` includes:

- 1,294 Native command comparisons and complete restored pipeline runs on Node:
  twenty raw sources, ten command variants, scalar/selected-host arithmetic and
  three mux formats; 90 PBM commands from three sources; four forced-clock cases.
  Units restore at every boundary. Cases cover typed dictionary precedence,
  ignored stream assignments, aliases, default negotiation, repeated output size
  and bitexact/frame-rate variants.
- Seven argv-planned actual Workflow jobs compare complete Native output. One
  persists fifteen commits across full Miniflare runtime replacement; another
  replaces an existing destination using `-y`. The local restarted Workflow uses
  explicit pause/resume reactivation, as in the pipeline/audio tests. This does
  not establish production automatic wake-up.
- Five unit contracts cover owned configuration, stream/scope resolution,
  unsupported operations, paths/overwrite conflicts, nested output-size binding
  and the inferred-versus-forced clock boundary. Workflow fixture requests with
  unsupported synchronization or conflicting paths are refused before starting.

The canonical capability manifest remains partial. Broader CLI checkpoint
planning, compressed video and measured production resource/conformance evidence
remain part of the original completion objective.

Output synchronization and inferred encoder cadence now have a separate bounded
checkpoint path. See [video-sync-pipeline.md](video-sync-pipeline.md) for supported
rate/mode/clock selections, independent positions, persisted pending runs and
current validation evidence. Earlier rejection boundaries above describe the
original unsynchronized implementation.
