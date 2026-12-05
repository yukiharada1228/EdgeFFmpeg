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
The API decoder now integrates owned profiles and bounded expansion. Backend
probe/state integration and color-dependent
side-data propagation still require implementation and Native Node/R2 comparisons. The two old ICC exclusions remain explicit until then.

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
configuration remains pending; the API encoder also writes ICC.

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
CLI runtime loading and probe-seeded decoder state are pending;
this API change does not establish full ICC pipeline compatibility.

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
its memory ledger. Pipeline loading, multiframe/probe state, R2/checkpoint
propagation and color-transform behavior still need full Native comparisons.
