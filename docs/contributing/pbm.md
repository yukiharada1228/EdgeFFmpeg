# PBM codec and packet stream

`@edge-ffmpeg/avcodec` exports `inspectPbmHeader`, `PbmHeaderParser`,
`decodePbm` and `encodePbm`. The decoder accepts one P1 ASCII or P4 binary image
and returns owned, tightly packed `monow` pixels. Zero bits mean white; one bits
mean black. The encoder accepts `monow`, copies visible row bytes (including
unused tail bits) and emits `P4\nWIDTH HEIGHT\n` followed by the raster. Positive
input row padding is excluded. Packet/frame clocks retain bigint precision and
copied rational time bases. Nonempty encoder metadata is explicitly unsupported.

Headers follow the pinned Native PNM token behavior: space, tab, CR and LF are
separators; header comments end at LF; dimension tokens use decimal numeric
prefixes and signed integer narrowing. Token storage is limited to 31 characters.
The final height separator consumes exactly one byte: CRLF leaves LF as the first
binary raster byte. ASCII raster decoding skips nondigits and takes each digit's
parity, including digits within raster comments. These details are reference
behavior, not general Netpbm format recommendations. Long malformed tokens and
recovery from arbitrary damaged headers are not certified.

Codec calls require positive frame and packet byte budgets; headers default to
4,096 bytes and cannot exceed 65,536. Dimensions and storage are checked before
allocation, with cancellation checks during parsing and row processing. Trailing
packet bytes are ignored by single-image decoding. Budget checks constrain
explicit buffers; they do not certify total production isolate memory or CPU.

`@edge-ffmpeg/containers` exports `openPbmStream`, an async iterator for
concatenated P1 and P4 images. It derives each extent from the shared header parser,
checks packet/read/header/frame-count budgets and emits owned packets with
sequential bigint timestamps and inverse frame-rate time bases. Header reads are
one byte each, so the header is validated before raster allocation. Payload reads
are bounded and accept short reads. P4 reads no following frame after consumer termination. P1 scans to the next
`P` outside comments or EOF, with at most one bounded block of lookahead.
The ASCII scan uses blocks up to the read limit and 4,096 bytes, and checks
packet budget before accepting each byte. Once the extent is known, the packet
is allocated and reread through the same generation-checked handle. This keeps
scan storage bounded even for long comments. One-byte header I/O has not been
optimized for R2 cost. Garbage resynchronization and other PNM formats remain
unimplemented. Both P1 and P4 use the declared CLI path below.

Canonical Native comparisons cover 48 codec outputs per Node and local
workerd/R2 path: four dimensions, ten header/raster variants, encoder output and
four numeric-token cases. Four complete framecrc comparisons cover two rates and
bitexact/default headers over six P4 packets, including payload bytes `#`, `P`
and 255. One R2 stream-copy comparison checks the complete Native output. Six
R2 fault controls check cancellation, write failure, changed and same-content
input replacement, frame and header budgets; none publishes output or staging
residue. Five unit assertions check ownership, exact clocks, boundary handling,
budgets, storage, cancellation and bounded reads. R2 fixture collection is capped
at 1 MiB; it is a test harness, not a production large-file streaming claim.

Scoped test results are retained under `.build/pbm`. Fixed local Native references
are test-only oracles; media runtime packages do not spawn or call FFmpeg. See
`packages/avcodec/NOTICE-PBM` for adapted source provenance. Status remains
`partial`: API evidence does not establish CLI or global codec conformance.


## CLI image2pipe integration

`createMediaBackend` routes explicitly declared `-f image2pipe -c:v pbm` input
to a bounded PBM backend. It supports P1/P4 packet copy, decoding to existing
same-size monow/gray/RGB/YUV targets and P4 re-encoding. Declared `-f rawvideo`
monow input also supports `-c:v pbm` output. The output format must be explicit:
`rawvideo`, `image2pipe` or `framecrc`. Default image2pipe encoder selection is
still mjpeg (unsupported here); callers select PBM explicitly. Frame limits,
input frame rates, scoped stream aliases/maps, bitexact framecrc headers and
transactional overwrite policy use the existing frontend/output machinery.

Example virtual-file command:

```typescript
await ffmpeg.exec([
  '-f', 'image2pipe', '-c:v', 'pbm', '-framerate', '30000/1001',
  '-i', '/input/images', '-c:v', 'rawvideo', '-pix_fmt', 'rgb24',
  '-f', 'rawvideo', '/output/pixels'
]);
```

Payload/header/converted-frame budgets are derived from buffer and resident
limits before opening an output. Reads and writes are bounded. A late truncated
or changed-dimension decoded frame aborts prepared output; frame limits stop
before parsing another packet. ASCII boundary discovery can read ahead within
one scan block; binary P4 packet limits need no following-packet read. Copy preserves packed tail bits and headers.
General malformed-input recovery and Native diagnostic/exit-code equivalence are
not certified. Cleanup failure is surfaced as output-publication failure.

The new CLI matrix matches 600 complete canonical Native command outputs per
Node/R2 runtime: 480 decode/conversion commands across 15 targets, four sizes,
scalar/default arithmetic, two rates and raw/framecrc output; 96 P4 encode
commands from raw/P4 input across three output formats; and 24 packet-copy
commands including zero/one/two/overrun frame limits and bitexact headers. Four
R2 cancellation/write/input-generation controls publish no output or staging
residue. Four units cover unsupported preflight, exact frame-limit reads, late
input failure and cleanup failure. The scoped CLI run passes 42 assertions.

General format-score/extension competition, image2 numbered-file handling,
monochrome output quantization from other formats, filters, arbitrary timing,
multiple inputs/outputs and measured production resource certification remain
open. No FFmpeg, Node API or Wasm dependency is added to this execution path.


## ASCII packetization evidence

The P1 scanner follows `libavcodec/pnm_parser.c`: a `P` outside a `#` comment
begins the next image, regardless of how many pixel digits precede it; comments
end at LF. Packet copy preserves trailing whitespace/comments, including an
unterminated final comment. The decoder's independent digit-parity behavior still
applies inside a packet. Mixed P1/P4 streams use exact binary extents so marker
bytes in a P4 raster never trigger ASCII boundaries. This adaptation's license
and source are recorded in `packages/containers/NOTICE-PBM`.

New canonical comparisons cover 912 complete commands per Node/R2 runtime: 720
ASCII/mixed input conversion commands across 15 targets, four dimensions,
scalar/default conversion and raw/framecrc output; 192 packet-copy/P4 encoding
commands including zero/one/two/overrun frame limits. Fixtures include P markers
inside comments, trailing whitespace, final comments without LF and digit-parity
rasters. Four R2 failure controls publish nothing. Six units cover exact packet
bytes/clocks, mixed binary markers, exact-budget lookahead and termination,
long-comment budgets/cancellation, invalid boundaries/range reads, and bounded
block I/O counts. General damaged-header resynchronization and full PNM parser
conformance remain open.


## PBM format detection

`-f pbm_pipe` selects this backend and defaults the input decoder to PBM, so
`-c:v pbm` before the input is optional. With no input format declaration, the
media dispatcher also recognizes the pinned PBM magic rule: initial P1/P4,
zero or more CR bytes, LF and then a decimal digit or `#`. The signature scan is
capped at 4,096 bytes (constant storage, one-byte reads). A tab, magic suffix,
leading whitespace or plus-signed dimension does not satisfy this conservative
magic rule, even though explicit PBM decoding can accept some of those headers.
File extensions do not force acceptance. A probe that reaches its scan limit is
not accepted; general Native probe scoring and extension competition are open.

Automatic dispatch reuses the exact handle already opened for the common input
probe. Its size and read function are captured before provider callbacks run;
there is no reopen between detection and decoding. Probe cancellation detaches
promptly even if a provider ignores the signal, and observes late failure. R2
conditional reads reject changed and same-content replacement during probing.
Unsupported explicit pbm_pipe codec/parameters fail before input/output I/O.

Canonical Native comparisons cover 551 complete commands per Node/R2 runtime:
480 conversion outputs across 15 targets, four dimensions, automatic/explicit
selection, binary/mixed ASCII inputs and raw/framecrc output; 64 copy/P4 encoding
outputs; and seven explicit header-style cases. Six unit assertions cover magic
variants/refusals, CR scan bounds, invalid reads/budgets, pending-read cancellation,
one immutable accepted reader and explicit preflight. Six R2 failure controls
include changed and same-content source replacement between the common probe and
PBM signature reads. No output or staging residue is published.

`compat/known-differences/pbm-parser-recovery.json` records the discovered Native
recovery difference: extra non-image suffixes or damaged subsequent headers may
be ignored/recovered by Native while this backend aborts transactionally. The
CRLF stream fixtures use exact packet extents; the extra-byte failure remains in
`.build/pbm-probe/initial.log`. This feature remains partial until those parser
and broader demuxer/command semantics are implemented and verified.


## Optional Native parser API mode

`openPbmStream(handle, {...options, parserMode: 'native'})` now exposes a second
parser mode. The default API mode remains `strict`. CLI copy, PBM decoding and P4 re-encoding
now select Native mode; explicit raw input keeps its separate encoder path. Native mode adapts `pnm_parse` and
`ff_combine_frame` from the pinned source. It feeds semantic 4,096-byte demux
chunks independently of physical read size, preserves retry windows, invalid
packet prefixes, buffered ASCII continuation/overread, binary remaining-byte
state and repeated EOF drains. Other PNM types are explicitly unsupported.

Recovery is not equivalent to deleting junk: a copied packet may contain an
invalid leading prefix or a one/two-byte EOF tail, and an incomplete binary
packet can be emitted at EOF. Callers must pass those packets to a decoder and
apply a separate error policy. This mode alone does not establish CLI output,
diagnostic, exit-code or partial-publication compatibility. Native mode also drives scoped CLI decoding and P4 re-encoding, with the error
policy described below. General decoder/filter queue semantics remain open.

Explicit packet/header/frame-count/read limits and cancellation remain enforced.
Working storage includes a semantic input block plus bounded pending/output/
overread buffers; packet limits are not a total-isolate memory measurement.
A consumer stopping after a packet can already have prefetched the remainder of
one semantic block. Returned packets own their data. General performance and
production heap/CPU certification remain open.

Seventy scoped inputs cover invalid prefixes/middle/suffixes, malformed headers,
truncated binary EOF, ASCII comment boundaries and binary sizes around 4,096 and
8,192 bytes. For each, canonical Native framecrc packet records and complete
image2pipe copy bytes match three Node physical-read profiles (1, 17 and 4,096)
and R2. This is 420 complete Native command outputs for Node and 140 for R2.
Five units cover prefix/tail preservation, truncated-packet flush versus strict
refusal, limits, ownership through overread drains, cancellation and read errors.
Six R2 failure controls publish no output or staging residue. The test fixture
collects at most 1 MiB; it is not a production large-file writer claim.


## CLI copy recovery and stream-info replay

CLI `-c:v copy` now uses Native parser mode for declared/detected PBM inputs.
It preserves invalid packet prefixes and short EOF tails where the reference
does, and drops buffered suffixes where the reference parser does. Empty input
returns 234 without creating an output. Copying to rawvideo with unknown
width/height likewise returns 234; image2pipe/framecrc permit unknown dimensions
for nonempty source streams. Exact diagnostic text and failed Native filesystem
side effects are not certified; transactional R2 failures publish nothing.

The copy mux header uses current Native parser dimensions from a separate
bounded replay over the same accepted reader. Default 5,000,000-byte and
5-second stream-info limits determine when to stop, while the remainder of an
already-read semantic block is still parsed. The probe retains no prefix packet
queue. Output then replays the accepted source with frame limits applied to
emitted packets. Consequently a frame limit does not prevent metadata reads or
bounded semantic-block lookahead. Changing metadata dimensions need not change
copied packet bytes. Source replacement between replay passes fails through R2's
conditional reads. Explicit probe-limit overrides and the complete Native
stream-info algorithm remain unimplemented.

Full command output and status match 262 canonical Node and 259 workerd/R2
comparisons: 73 malformed/empty/short/EOF inputs across rawvideo, image2pipe and
framecrc; 40 changing-dimension sequences around analysis-time and block
boundaries (two rates, zero/one output frame); plus three 5 MB byte-boundary
sequences on Node. Three new units check prefix/tail metadata and one reader,
raw mux refusal before output creation, and surfaced cleanup failure. Four R2
write/cancel/generation controls publish no output or staging residue. A prior
unit contract now permits bounded metadata reads while retaining its exact
output-frame assertion; the migration is recorded under `.build/pbm-copy-recovery`.

General decode queue lookahead, changing dimensions and exact diagnostic text
remain open; scoped decoding and error-rate options are described below.


## CLI decode and P4 re-encode recovery

PBM decoding now uses Native parser mode plus the shared stream-info replay.
Invalid codec packets produce `decode-error` diagnostics and are skipped by
default; budget, read, cancellation and unsupported-format failures are not
converted into codec warnings. Framecrc retains source PTS gaps. Rawvideo and
image2pipe use the existing Native VSCFR synchronization model, including previous
versus current frame duplication and EOF history, rather than filling every gap
with the same frame. Output frame limits apply after synchronization.

The default error-rate comparison follows Native float32 errors/(decoded+errors)
against float32 2/3. Exceeding it returns 69. `-xerror` returns 183 on the first
codec failure; `-noxerror` follows command order and restores default continuation.
An xerror failure before the first valid frame produces no initialized output.
Once an output is initialized, a deterministic codec failure can seal a valid
prefix (including a header-only output) and return that published path in
`ExecResult.outputs` together with the nonzero exit code and diagnostics.
Applications must inspect both fields. This is distinct from I/O, source
replacement, cancellation or cleanup failure, which abort uncommitted output.
A one-byte generation fence rechecks the accepted source before copy/decode
publication, including when all media bytes were already prefetched.

Five units cover PTS gaps/warnings, the default error-rate boundary, early/late
xerror partial publication, xerror toggle order and source/write/cancel fences.
Full Native output/status matches 852 commands per Node and workerd/R2 runtime:
14 short malformed/gap sequences across two encoder choices, three muxers,
xerror/default policy and four frame limits; plus 15 conversion targets over two
rates and scalar/default arithmetic. Decoder error-category counts use a Native
oracle with repeated-log suppression disabled (`repeat+error`); exact log text,
prefix addresses and default repeated-message rendering are not certified.
Four R2 fault controls publish nothing. A prior truncation-refusal unit was
migrated to check Native warning/recovery while retaining changing-dimension
refusal; its recorded migration preserves all other contract objects.

Output-limit handling drains the already-read semantic block without retaining a
packet queue and stops before new input blocks. These short-input comparisons
do not certify Native's complete asynchronous decoder/filter queue lookahead on
long inputs. Changing decoded dimensions, raw-input
encoder xerror behavior, other PNM codecs, full log rendering and measured
production resource certification remain incomplete. They remain part of the
full project objective; this change does not establish global conformance.


## Configurable decoder error rate

`-max_error_rate` is now parsed as a global option, including occurrences after
an input or output. PBM decoding uses its final valid value; every occurrence is
validated in order before input I/O, so an earlier invalid value cannot be hidden
by a later replacement. Copy validates the value but has no decoder error-rate
check. The raw-input PBM encoder also reports status 69 with a sealed output when
a negative threshold makes even zero decoder errors exceed the limit.

The bounded grammar follows `parse_number`/`av_strtod`, not arithmetic expression
parsing: decimal/scientific forms, C hexadecimal/profile behavior, SI/binary
prefixes, B byte multiplier, dB suffix and special values. Assignment rounds to
float32. Empty string is zero; leading C whitespace can be accepted, trailing
whitespace is rejected. Unsigned `0x` uses unsigned-long integer conversion,
whereas signed or leading-whitespace hexadecimal floats reach C strtod semantics.
NaN, infinities, negative values and values above one are accepted by Native;
NaN disables the ordered rate comparison. NaN payload syntax and hexadecimal
rounding use the selected reference libc profile. Inputs are capped at 256
characters and NUL is refused. Other backends still explicitly reject this option
until their own error policies are implemented.

Forty-four value forms plus xerror/copy/raw-encoder scope match 900 complete
Native command outputs/statuses per Node/R2 runtime. A test-only kernel links the
pinned avutil library and verifies more than 290 scalar conversions, including
all suffix prefixes and float32 underflow/overflow/rounding boundaries. Finite
values, infinities and signed zero match bits; NaN classification is checked
without a NaN payload-bit guarantee. Build provenance records source, compiler,
reference libraries and executable hashes. Four units check global scope,
bounded grammar, invalid-before-I/O behavior and final-value/partial-publication
semantics. New Native tests select the actual reference numeric profile.

The regression run also exposed a prior verification overclaim: the same pinned
zero-frame Native command emits either four or six decoder warnings under
concurrent execution while output/status stay identical. The 120-run evidence is
under `.build/pbm-error-rate/native-limit-concurrent.json`. Error-category counts
are now compared exactly only for unlimited output; limited-output byte/status
checks remain exact. Twenty-eight earlier contract scopes were corrected with
an explicit migration; their other assertions and IDs are preserved. This queue
scheduling issue can occur even for short input, and general limited-output
queue/error-count equivalence is not certified.


## Changing decoded dimensions

PBM decoding to fourteen byte-addressed gray/RGB/YUV targets now fixes output
geometry from the first actual decoded frame and resizes subsequent frames with
the new packed-monochrome bicubic kernel. Copy retains its distinct stream-info
metadata model. Full Native CLI comparisons cover 1,008 outputs per Node/R2
runtime. See [monochrome-resize.md](monochrome-resize.md) for arithmetic, resource
bounds, matrix and fault evidence. Packed monow/P4 output quantization, explicit
PBM filter commands and general color profiles remain unimplemented/unverified;
they are not silently approximated by gray8 conversion.

## Explicit static video filters

PBM decode and raw-input PBM encoding now accept the shared bounded linear video
filter compiler through -vf and its supported -filter stream aliases. Static
null/copy, vertical reflection, transpose, explicit gray horizontal reflection,
format/negate and bicubic scale chains are compared with the pinned Native.
Encoder output format participates in negotiation, including monow/monob.
Filtering and streamcopy conflict before input I/O. Unsupported syntax and
actor/temporal-only operators still fail explicitly.

For decoded PBM dimension changes, each input geometry gets a fresh bounded
plan and an output-size constraint matching the first output frame. The encoder
geometry stays fixed. Plan frame, state and intermediate payload bounds are
checked before output is opened and again on reconfiguration. Existing decoder
error-rate policy, timestamp recovery and final generation fence remain active.
Raw-input encoding now also fences the accepted source immediately before commit,
so replacing even a fully buffered one-frame source aborts publication.

The selected matrix compares 736 complete Native commands per Node and workerd/R2
runtime: 480 decoded PBM filter commands, 160 raw-input PBM encoding commands and
96 changing-size commands. Eight filter specifications, three fixed geometries,
five output pixel formats, scalar/host-default arithmetic and raw/framecrc/P4
muxing are covered. R2 fault cases cover both decode and raw encode branches.
See .build/pbm-filters for scoped evidence. These are not full filter certificates.

The Native hflip query excludes bitstreams and packed unequal-chroma layouts.
Its automatic mono-input negotiation can choose bgr4_byte, whose output quantizer
is still unimplemented here. That command fails before output; explicitly
requesting format=gray,hflip selects a separately tested Native command. No
substitution is performed. Other PNM formats, actor/temporal graphs, general
color profiles and complete Native scheduling/error behavior remain open. Earlier
sections describe the historical input-only and implicit-resize additions; the
current explicit-filter scope is this section.

## Default low-color output and automatic hflip

The four byte-stored low-color quantizers are now connected. Automatic monow/
monob hflip can use Native's chosen bgr4_byte intermediate and convert back to
packed output. The previous explicit refusal is superseded for this tested path.
PBM output in rgb4_byte/bgr4_byte/rgb8/bgr8 also retains default diffusion across
frames and resets scaler/filter context on dimension reconfiguration. See
low-color-output.md for matrices, state ownership and remaining boundaries.


## Explicit output size and PBM encoder fallback

Output `-s` now constrains the final linear-filter geometry, including changing
input dimensions, natural format negotiation and time/rate/aspect composition.
Stream copy ignores the size. Valid regular requested encoder pixel names select
PBM's monow format; the requested format need not have storage here. Unknown
names fail before input access. See [PBM output sizing](pbm-output-size.md) for
Native comparisons, raw-input routing and remaining strict-format limits.
