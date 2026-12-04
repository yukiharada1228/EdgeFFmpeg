# Bounded synchronized video checkpoint pipeline

The checkpoint video command planner now lowers `-r`, `-fpsmax`, `-fps_mode`
and `-enc_time_base` into a synchronized pipeline. It reuses the ordinary output
option/clock parsers and Native timing decision implementation. Inferred raw
video cadence can also select this pipeline when the encoder clock differs from
the declared input cadence. Rawvideo and PBM encoding, and rawvideo/image2pipe/
framecrc output remain finite fixed linear graph operations.

```typescript
const plan = planVideoCheckpointCommand([
  '-f', 'rawvideo', '-s', '9x9', '-pix_fmt', 'gray',
  '-framerate', '25', '-i', '/input/source',
  '-vf', 'scale=7:11', '-pix_fmt', 'rgb8', '-c:v', 'rawvideo',
  '-r', '250', '-f', 'rawvideo', '/output/result',
], pinnedInput, {
  unitFrames: 3, unitPackets: 1,
  arithmetic: 'scalar', limits,
});
const component = createVideoCheckpointPipeline(plan.config, pinnedInput);
```

This example can read three source frames in one producer unit but writes at
most one output packet per outer unit. Duplicating a frame does not allocate one
array per copy. A compressed pending run records payload, source frame index,
first remaining PTS, count and duration. The next unit can emit another copy
without advancing inputPosition. Output bytes still advance, so the unchanged
journal accepts the transition. If a unit drops queued inputs without emitting,
it consumes another bounded producer unit or reaches a terminal boundary; it
does not commit an idle nonterminal decision.

The pipeline preserves several distinct positions:

- `received` / journal inputPosition: physical producer frames within the input
  window, including output-seek preroll.
- The encoder synchronizer's input count: filtered packets consumed from the
  encoded queue after source/output trim.
- Its decision frame count: all scheduled copies, including pending copies.
- Actual drained output frames/bytes and the outer unit revision.

The existing raw/PBM pipeline remains the producer. Its fixed linear graph and
independent dither contexts advance at source cadence, before duplication. An
unconsumed encoded producer queue is saved alongside timing state and at most
two pending runs. Each run has an independent cursor. Thus a restart after a
partly emitted run retains both scaler history and the correct previously
received packet. Raw/PBM encoding is stateless with respect to timestamps in
these byte payloads; output runs supply authoritative target PTS/duration.
Compressed codec state is not implemented by this wrapper.

Output seeking trims before synchronization but after filtering. The planner
retains source-clock PTS in the synchronized producer timeline and passes the
output offset separately to the synchronizer. Rounded filter duration and exact
encoder deadline are separate constraints; frame limits apply to output copies.
This differs from the older one-packet-per-input timeline path. Copyts, source
seek and direct-stream clock selection are resolved through the shared helpers.
When no source frame initializes encoding, the empty framecrc header uses the
Native fallback filter clock, including high-rate seek-beyond-EOF cases.

`config.synchronization` is a JSON-only immutable policy containing mode, exact
string rational timeBase/frameRate, signed startUs, optional durationUs/maxFrames,
maxCopies and unitPackets. The command planner fills it, and direct API callers
can supply it. `unitPackets` limits drained packets only in synchronized mode;
unitFrames still bounds each producer read group. Contradictory rate/mode or
rate/maximum-rate options fail before execution.

Preflight simulates timing decisions with tiny symbolic payloads, without input
reads or pixel decoding. It keeps at most 256 unit boundaries. Those boundaries
bind input/output positions, producer revisions, queue counts, pending cursors,
closure/limit flags and a complete numeric synchronization fingerprint. It does
not cache one record per output copy. An excessive unit count fails before I/O.
Short output limits can cap the producer's read window without scanning a long
source. Preflight reports exact emitted count/bytes/unit count and maximum
bounded output chunk, plus conservative state/typed-payload memory bounds.
Private producer chunk capacity is independent of the outer output chunk limit.

The state schema/validator is shared in video-checkpoint-config.ts. Configurations
without synchronization continue through the previous pipeline/wire codecs.
The synchronized wire implementation is `fixed-linear-sync-v1`: a canonical
length-prefixed header plus producer state, retained synchronization state,
remaining queue and pending payloads. Queue/pending lengths and checksums, nested
state counters, configuration, numeric fingerprint and the outer journal head
are validated. Root and nested payloads own their storage. Interrupted processing
poisons the live state; restore resumes a previous complete boundary with a new
component state. Reentrancy and foreign/disposed states are refused.

The new `validateSnapshot(bytes, position, signal?)` method checks a complete
(nonterminal or terminal) snapshot without source I/O. Final validation can
therefore accept an output-limited job whose producer did not consume the whole
logical source. It also survives deletion of the original input after the job
finishes. Validation works from one owned decode before signal callbacks.
Actual unfinished restoration/processing still requires the pinned input
version and fences output-only units as well as read units.

Bind this component to the existing checkpoint runner/Workflow exactly as before,
checking plan.unitBytes/stateBytes against maxObjectBytes and passing
validateFinal as the no-patch finalizer callback. The test registry code identity
advances to video-checkpoint-pipeline-v3. The outer Core envelope and R2 digests
remain responsible for job/input/graph/code identity and cryptographic integrity.
The computed resident bound is not a measurement of complete isolate heap;
production memory/CPU measurements remain required.

Scoped verification in `.build/video-sync-pipeline` includes:

- 2,898 complete Native command/file comparisons with restoration after every
  unit: twenty raw source layouts and three PBM source layouts, fifteen output
  policies, scalar/selected-host arithmetic and three muxers. Additional source
  clocks 30000/1001, 7/3 and 1000, inferred raw/PBM cadence and wide CRC timestamp
  boundaries are covered. Both queue and pending-run state are exercised.
- Eighteen Native-identical actual Workflow jobs. The main job emits fifty
  one-packet units at 250 fps, restarts while input position is unchanged and a
  duplicate is still pending, replays a lost acknowledgement and refuses a stale
  owner. Orphan collection preserves committed references. Other profiles cover
  drop/duplicate policies, explicit encoder clocks, limits, empty output and PBM.
  Finished publication replay succeeds after source deletion. Two further jobs
  refuse source replacement/cancellation during output-only work. Local persisted
  Workflows use explicit pause/resume reactivation after runtime replacement.
- Six units check pending/queue ownership, output-only progress, short output on
  a long source, output-vs-private-buffer budgets, corruption/identity/counters,
  locks/failure recovery, pure terminal validation and canonical policy.

Three previous command-planner/Workflow contracts migrate newly supported rate
and inferred-clock operations to positive checks while retaining contradictory
clock and unsupported-operation refusals. Existing compatibility assertions are
kept. The composed Native regression run uses a larger operational timeout and
two workers; each Native process still has its explicit execution timeout.

This connects synchronized CLI planning to the resumable component and registered
Workflow example. It does not transparently replace every ordinary FFmpeg.exec
backend. General compressed/temporal/nonlinear state, multi-WorkUnit orchestration,
remaining feature breadth and measured production conformance remain incomplete.

The ordinary single-input rawvideo encoder now also supports synchronized
streaming through FFmpeg.exec/createMediaBackend. Its separate evidence and
non-durable execution scope are described in
[video-sync-cli.md](video-sync-cli.md). Other backend integration limits remain.
