# Fixed linear video plan checkpoints

VideoFilterPlan exposes frames, statefulStages, checkpointable, checkpoint,
restore and dispose. A complete apply advances the graph counter once. Each
conversion owns an independent sequential scaler context, so a chain containing
multiple low-color stages snapshots every error row set. Frame-local operators
need no payload. A failed partial apply poisons the plan, and snapshot/restore
locks prevent reentrant mutation. Shape, output format and budget preflight
still runs before frame processing.

Compile the same fixed graph and source/output geometry to restore into a fresh
plan. Checkpoint metadata binds the exact description, source format/size,
negotiation options, arithmetic and configured stages. expectedFrames can bind
its uint64 position to the execution envelope. Restore validates the canonical
outer container, complete ordered stage list, each component configuration and
position, payload lengths and component checksums, then adopts all states
atomically. A rejected restore leaves the unused plan available for a valid
retry. Bytes never alias live state. Unsupported stateful operators cannot be
silently snapshotted; checkpointable records that boundary.

```ts
const limits = {maxFrameBytes: 1 << 20, maxStateBytes: 1 << 20,
                maxCheckpointBytes: 1 << 20};
const compile = () => compileVideoFilterChain('scale=7:11,format=rgb8')
  .plan('gray', 9, 9, {arithmetic: 'scalar'});
let plan = compile();
const output = plan.apply(firstFrame, limits);
const checkpoint = plan.checkpoint(limits);
// Commit output and the content-addressed checkpoint under the Core contract.
plan.dispose();
plan = compile();
plan.restore(checkpoint, {...limits, expectedFrames: 1n});
const nextOutput = plan.apply(nextFrame, limits);
```

createPixelResizeContext likewise exposes checkpoint/restore/dispose and frames
for an initialized low-color context. Its first restored call must match the
saved numeric configuration. Normal geometry/profile changes recreate state;
a failed context must be discarded. Graph checkpoints do not accept an external
ditherState injected through apply options, because each stage owns its state.
Aggregate budgets must include live stage state, coefficient tables, frames and
checkpoint copies; maxCheckpointBytes controls the complete encoded container.

Timed planning now exposes statefulRegistration, including automatic low-color
converters, in registration-index space. statefulNodes retains original-node
indices and also marks explicit low-color scales. These are planning metadata;
nonlinear/replay/actor/timed runtime state export is not implemented by this API.

The Native transpose query uses every non-paletted/non-bitstream software format
with equal chroma subsampling. This enables its chosen byte-stored low-color
intermediates for monochrome input. Four systematic source formats now enter the
fused low-color scaler through Native's eight-bit palette-YUV stage. Gray full
range is handled before matrix output directly; RGB, monochrome and palette
internal YUV uses Native's range override. These corrections fix multi-stage
quantization differences. Numeric dither implementation default-low-color-v2
rejects old v1 blobs; the structural state wire version remains 1.

Tests compare 280 four-frame Native commands and 840 resumed variants per Node
and workerd/R2 runtime: twenty sources, seven chains and scalar/selected-host
arithmetic, including two low-color stages, automatic intermediates and a
stateless chain. A fresh Worker restores all stages from persisted R2 after
disposal. Core envelopes, content-addressed state/raw-prefix objects, exact clocks
and final input-generation fences are checked. Thirteen fault cases cover
identity, prefix size/content, state digest/checksum, graph/profile/position,
budgets, cancellation, writes and source changes with no final output or residue.

Automatic CLI/Workflow orchestration, arbitrary graph/temporal state codecs,
complete color profiles, other codec/container/filter/protocol coverage and
measured production conformance remain open. This fixed linear codec does not
certify general distributed video execution.
