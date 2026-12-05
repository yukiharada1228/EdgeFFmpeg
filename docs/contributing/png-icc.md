# PNG ICC investigation

Native observations are recorded by
`node tools/differential-runner/png-icc/characterize.mjs` in
`.build/png-icc-characterize.json`. The current investigation contains 181
cases and 362 FFmpeg/ffprobe commands: profile sizes and compression levels,
keyword bytes/limits, partial and corrupt streams, chunk priority/duplicates,
late chunks, fifteen PNG wire formats and 35-frame worker sequences. It binds
source snapshots and reverifies the independently reviewed filter oracle.
It is Native characterization, not an EdgeFFmpeg compatibility receipt.

Observed behavior and pinned pngdec.c/pngenc.c explain several requirements:

- Native retains arbitrary profile bytes; it does not require a valid ICC
  document for this opaque side-data path. Empty profiles remain side data,
  although the encoder emits no iCCP chunk for zero-length data.
- A keyword may contain up to 79 bytes before its zero terminator. Encoding
  truncates to 79 bytes and substitutes `icc` for an empty name. Raw bytes need
  preservation independently of their UTF-8 interpretation.
- Invalid compression methods/checksums fail decoding. Empty and some truncated
  zlib inputs yield an empty or partial profile; trailing bytes and additional
  members are ignored. Native's output-buffer growth affects partial streams.
  The ICC path therefore cannot simply reuse exact-extent IDAT inflation.
- cICP takes priority over ICC attachment. Otherwise ICC blocks sRGB/cHRM/gamma
  updates at first IDAT, but previous codec fields remain. An empty profile also
  participates. Late ICC chunks are validated without attaching to that frame;
  a later gAMA dictionary tag may still be present.
- Stream probing uses AVDISCARD_ALL and skips iCCP while reading sRGB/cHRM/gAMA.
  The actual decoder can inherit those probe colors even when ICC blocks later
  updates. Explicit input primaries/transfer values override that inherited
  seed. API comparisons must control the initial codec state rather than confuse
  stream probing with one fresh decode.
- The encoder writes ICC before the other color chunks, suppresses cICP when
  ICC side data exists and still writes sRGB when frame primaries/transfer match
  sRGB. ICC compression uses the encoder level and its own call pattern.

A separate pinned [metadata reactor](../../tools/codecs/zlib-metadata/README.md)
provides bounded zlib primitives without changing the existing PNG row module.
The decoder and encoder integrate owned profiles, bounded expansion and the
backend paths described below. Broader color-dependent side-data propagation
still needs broader Native comparisons. Checkpoint evidence and the removal
of the two older ICC exclusions are described below.

## Runtime inflation adapter

`packages/avcodec/src/png-metadata.ts` now provides a reusable, explicitly
closed metadata inflater session. The owner supplies a resident-memory ledger;
the instance, temporary output chunks, final copy and returned profile have
separate leases. Returned profiles survive closing the session and have an
idempotent release. Expansion failure, allocator failure and cancellation roll
back temporary ownership. The synchronous call borrows input without retaining
it. Callers must include retained profile bytes in their frame and cumulative
inflation limits when wiring it into PNG decoding.

The adapter models Native AVBPrint logical output windows independently of the
reactor's 4 KiB physical output. In particular, a truncated stream can stop at
a full 1003-byte first window even when another byte is internally recoverable.
144 live pinned-Native comparisons cover two payload patterns, six output sizes
and twelve truncation positions. Unit and workerd checks additionally exercise
fixed memory, profile ownership, rollback, cancellation and stored input larger
than the reactor input capacity. The adapter now feeds PNG frame metadata through the API decoder; backend
configuration is described below; the API encoder also writes ICC.

## API decoding

`decodePng` accepts a trusted `metadataModule`, required when any iCCP chunk is
present. Its returned `metadata.iccProfile` is a `PngIccProfile` containing owned
`Uint8Array` values `data` and `name`; the name preserves raw keyword bytes.
Profiles are frame-local, including zero-length profiles. Every iCCP is
validated, including late chunks and profiles superseded by another profile or
cICP. Only the last profile preceding the first IDAT attaches, unless cICP
takes priority. An unavailable module produces an explicit error.

The frame budget includes retained profile and keyword bytes. The inflation
budget includes raster bytes plus the cumulative expansion of every ICC chunk.
The resident budget includes the module, prior retained profile, temporary
output chunks, final profile copy and preflighted raster workspace. A decoder
session is reused within one frame and closed before raster inflation.

Fresh decoding preserves prior color enums when ICC takes priority and clears
the early gamma tag; a late gAMA can add the tag again. Stream header inspection
continues to ignore ICC unless explicitly given early-profile presence, matching
Native probing. 166 live Native comparisons cover the single-frame investigation
cases with explicit input colors 2/2, independently checking profile bytes, raw
keyword, color fields and gamma. Unit/workerd tests cover ownership, empty and
discarded profiles, duplicate/late priority and cumulative resource bounds.
CLI runtime loading and probe-seeded decoder state are described below.
This API evidence alone does not establish full ICC pipeline compatibility.

## API encoding

`encodePng` now snapshots opaque ICC bytes and the keyword before suspension.
Nonempty profiles require the explicit ancillary `metadataModule`; zero-length
profiles emit no iCCP, while their presence still suppresses cICP. Missing or
empty names use `icc`; embedded NUL terminates the keyword and encoding truncates
to 79 raw bytes. ICC is written before color chunks. sRGB/cHRM/gAMA behavior is
preserved. Invalid profile metadata fails explicitly.

Metadata is compressed independently from pixel rows and streamed directly into
the bounded packet buffer, with the iCCP length/CRC finalized afterward. Stored
level 0 uses 65535-byte blocks with an Adler checksum, matching the pinned
Native one-call layout. Other levels use the fixed-memory metadata reactor;
profile output does not retain a second complete compressed copy. Owned profile
data counts against the frame and resident budgets. All leases unwind on
compression failure, packet overflow and cancellation.

216 live Native comparisons now verify decoded fields and the complete encoded
PNG bytes, including 40 size/level combinations around 65535-byte stored blocks
and 1 MiB input-feed boundaries through 2 MiB profiles, and ten cases with
explicit inherited color seeds and empty/nonempty profiles. Workerd separately
compares 25 profile size/level round trips with the API implementation and checks
its memory ledger. Pipeline loading, multiframe/probe state and R2 comparisons are described below;
checkpoint evidence is described below, and broader color-transform behavior
remains to verify.

## Backend and launcher wiring

`createMediaBackend({png:{module,metadataModule}})` now passes the ancillary
module to PNG decoding and encoding. `module` supplies row compression; a
metadata-only configuration can decode ICC to rawvideo without it. Initial
color primaries/transfer inherit the first stream-probe header inspection,
which intentionally ignores ICC; explicit input codec colors override that
seed. Subsequent color state commits the successful decoded frame's fields,
while per-worker private gamma state comes from chunk inspection. ICC itself
is frame-local and is never installed as persistent worker state.

The real Node launcher accepts `--png-metadata-wasm <file>` alongside
`--png-zlib-wasm <file>`. Both loaders bound reads, require regular files,
verify the declared size and SHA-256 against their respective pinned inputs,
and compile only those bytes. Hash checks repeat even with a cached launcher
bundle. A metadata-only flag supports PNG decoding to rawvideo; encoding also
requires the row module. The usual launcher resource-budget flags still apply.

295 CLI cases compare full output against the pinned Native binary through
both the in-memory backend and actual workerd/R2 storage. They include all 181
investigation inputs, 35-frame sequences across five thread counts, color and
palette conversion, resizing, selection, output seeking and explicit input
color overrides. R2 checks also verify committed outputs and empty staging;
missing modules, resident-budget failure, cancellation and write faults must
leave no output or temporary objects. Real launcher tests cover ICC round trips,
metadata-only decoding, altered/oversized modules and same-path cache tampering.

Broader color-dependent side-data transforms and Linux platform receipts
remain pending. These tests do not promote the Native pin.

## Filter checkpoint handoff

The linear filter checkpoint stores scaler/dither state, not source frames or
decoder state. ICC remains owned frame metadata. Handoff tests rebuild decoder
state by replaying immutable PNG input; they do not serialize a live PNG decoder.
No filter wire-format change is needed to pass ICC to the resumed graph.

Ten sequence/filter combinations cover first-only, rotating and late ICC with
35 frames, decoder thread counts 1/3/16, palette conversion and chained scaling.
Each uses splits 1/2/3/7/14/17/34. Node restores a fresh plan, checks canonical
reserialization and mutates the borrowed checkpoint bytes before continuing.
Workerd persists immutable source, filter states, output prefixes and bounded
handoffs in R2, then destroys and recreates the isolate before resuming. Input,
state and prefix digests are rechecked. Every resumed complete PNG stream must
match an actual Native run, including ICC chunks; corrupted state is rejected
without returning resumed output.

The two ICC fixtures previously excluded from the older PNG color suite now
participate. That API harness explicitly applies Native stream-probe color hints
before fresh decoding, supplies the pinned metadata module and checks complete
Native reencoding in Node and R2. This is a harness initialization change; fresh
`decodePng` still honors its caller-provided initial color state.

## Input seek and normal Linux scope

ICC input-seek comparisons now cover all fifteen 35-frame sequence/thread
combinations, both `image2pipe` and indexed `png_pipe`, five seek values
(-0.04, 0, 0.001, 0.04 and 0.64 seconds), and null/palette-resize filtering.
The PNG decoder is explicitly selected on both sides. All 300 cases compare
complete output bytes with an actual Native file input in Node and separately
in workerd/R2; failed processing must not publish an output. Node filter
arithmetic is selected for the reviewed host architecture.

The committed normal Linux manifest now includes all twelve ICC/metadata test
files, bringing its full PNG/QOI scope to 156 files. Its existing source, pin,
artifact, exact-file-set and no-skip gates are unchanged. Registering that scope
does not by itself prove a successful Linux receipt or certify ICC compatibility.
