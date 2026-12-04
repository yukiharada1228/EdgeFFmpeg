# Time selection and filter preroll in resumable video

The video checkpoint command planner now resolves input/output `-ss`, `-t`,
`-to`, output frame limits and the shared timestamp flags through the ordinary
rawvideo time-range implementation. Selection includes physical demux seeking,
forced decoder cadence, fractional rounding, duration/stop priority, signed seeks,
copyts and empty selections. Unsupported separate inferred encoder cadence,
streamcopy and temporal/nonlinear graph state still require further work.

The key distinction is where frames are discarded. Input seeking/trimming
precedes the graph, so the first accepted input frame starts fresh filter state.
Output seeking/trimming follows filtering. In particular, an error-diffusion
scaler has already consumed the frames before the first emitted frame. Skipping
those reads would change the output even if frame counts and timestamps matched.
The ordinary `executeRawVideo` path had this issue; it now filters the discarded
prefix as well. Its streamcopy path is unchanged.

For example, at 25 fps, output `-ss 0.08` discards two filtered frames. A job with
one frame per unit commits two units of filter history before emitting a raw
packet. It can restart in either unit and continue with the same error rows.
Input `-ss 0.08` instead begins at physical frame 2 with fresh state. Comparing
these two outputs with Native exposed the original bug.

The command planner adds an owned immutable optional timeline to pipeline config:

```typescript
timeline: {
  start: '0',       // physical first frame after input trim
  frames: '24',    // all frames the graph must process, including output preroll
  skip: '2',       // processed prefix with no emitted packets
  pts: '0',        // timestamp of the first emitted frame
  inputTrim: false // the same graph-negotiation hint used by ordinary rawvideo
}
```

The timeline is identity-bound in canonical config and checked before source I/O.
Decimal fields must be canonical nonnegative int64, skip cannot exceed frames,
source bounds must hold and final timestamps must fit int64. `inputTrim` preserves
the graph's automatic conversion registration order. The existing outer Core
identity, journal SHA-256 and pinned input-generation checks remain mandatory.

`plan.frames` and state `received` count graph frames including preroll;
`plan.outputFrames` counts emitted packets. Journal inputPosition is progress
relative to timeline.start, so an absolute source frame is start + received.
OutputPosition remains committed bytes. Unit/revision bounds include discarded
frames and may reject a large preroll rather than hiding unbounded work in one
invocation. Processing is still streamed, without buffering that prefix.

The framecrc header is emitted once, in the first unit, even when all following
packets are discarded. Packet PTS/DTS begin at the selected output origin and
retain one-frame cadence; current supported raw/PBM packets have duration 1.
The byte-count model accounts for decimal timestamp width, including crossing
10-digit boundaries. Pipeline snapshots include complete filter history even
when a unit emitted no packet. The current fixed spatial operators do not use
temporal timestamp expressions; temporal operators need their own clock/state
integration before becoming checkpointable.

A finite nonempty input can select no output frames (`-frames:v 0`, a duration
limit or seeking beyond EOF). A zero-frame processing window still has one
terminal journal revision. Its nested filter-state length is zero, because no
frame initialized a component state; restore never invents error rows or calls
the filter's completed-frame codec. Empty raw output is a real zero-byte committed
object, and empty framecrc output retains its Native header. An output-only seek
beyond EOF processes the bounded prefix and therefore has real filter state,
even though it emits no packets.

Timeline snapshots use `raw-video-pipeline-timeline-v1`. Configurations without
a timeline retain the old `raw-video-pipeline-v1` path. Numeric dither state stays
v2. Empty nested state is accepted only for a zero-frame processing window;
nonempty windows still require the strict nested filter codec and counters.
Terminal validation and publication replay remain independent of the original
input after the journal has finished. The Workflow fixture's registered code
identity advances to `video-checkpoint-pipeline-v2`; applications must likewise
version their registered code/artifacts when adopting changed execution logic.

Scoped evidence under `.build/video-time` covers:

- 4,800 complete Native command comparisons and restored pipeline runs: twenty
  raw source layouts and three PBM source layouts, twenty-five time selections,
  scalar/selected-host arithmetic and three muxers. Three additional rates
  (30000/1001, 7/3, 1000) cover three raw source layouts. Every unit serializes,
  disposes and restores. Cases include two independent stateful scalers,
  empty selections, copied timestamps, signed/fractional boundaries, forced
  decoder clocks and timestamps crossing ten decimal digits.
- 756 complete ordinary CLI command comparisons per Node and workerd/R2 runtime:
  seven sources, both raw/framecrc muxers, scalar/host arithmetic, all time
  selections and extra automatic conversion/output-size histories. Four R2
  fault controls reject cancellation, writer failure and input mutation or
  replacement without publishing output or retaining staging objects.
- Fourteen Native-identical actual Workflow jobs. A full runtime replacement
  occurs after a committed discarded frame with zero output bytes. Remaining
  jobs cover input seeking, stop/duration/frame limits, empty raw/CRC/PBM output,
  copyts, forced clocks and wide timestamps. Publication replay survives deletion
  of each completed input. Another job rejects source replacement during preroll
  without advancing its committed prefix or publishing output. Local persisted
  Workflows use explicit pause/resume reactivation after process restart.
- Five units exercise source-window binding, discarded-prefix snapshots,
  canonical limits, empty terminal state, timeline identity and CRC byte counts.

One prior command-planner rejection contract now verifies successful time/frame
selection, while retaining rejection checks for unsupported synchronization,
streamcopy, complex/multiple-file execution and oversized filter config. Its
explicit migration and all new test/result/source evidence are retained in the
scoped audit. Remaining temporal/codec breadth, generalized distributed CLI
orchestration and measured production behavior are still part of the original
completion objective.
