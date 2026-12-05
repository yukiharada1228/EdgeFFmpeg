# PNG codec scope

`decodePng(packet, options)` is an asynchronous codec API. It supports standard
PNG grayscale (1/2/4/8/16 bits), RGB (8/16), indexed color (1/2/4/8), grayscale
with alpha (8/16) and RGBA (8/16). Both sequential and Adam7 layouts reconstruct
all five PNG scanline filters. Palette/transparency and low-depth expansion
follow the pinned FFmpeg decoder, including its transparent-key comparison.
Noninterlaced monochrome preserves unused wire bits in the last byte of a row;
interlaced passes scatter visible bits. Fifty-six nonzero-padding cases guard
this distinction rather than masking raw packet bytes before comparison.

Returned formats are monob, gray, gray16be, rgb24, rgb48be, pal8, ya8, ya16be,
rgba and rgba64be. Palettes use the existing little-endian BGRA byte layout.
The five additional high-depth/gray-alpha formats have tight packed wire layouts;
this does not add their color conversions or resizing. Frame storage is owned,
planes do not overlap, and packet timestamp values/time bases are snapshotted
before awaiting decompression. The input bytes are also snapshotted so later
caller mutation cannot bypass CRC checking or change decoded output.

Options require positive maxPacketBytes, maxFrameBytes, maxInflatedBytes and
maxResidentBytes. The resident payload plan counts the owned packet snapshot,
output, exact inflated scanlines, two predictor rows and the configured maximum
decompression chunk (65,536 bytes by default). Chunk descriptors are separately
bounded by maxChunks (4,096 by default). Inflation rejects missing or excess
scanline bytes and chunks exceeding the chosen bound. CRC checking is on by
default and can be explicitly disabled. This strict default and framing checks
can reject malformed inputs accepted by Native's default error policy.

Cancellation is checked before allocation, during CRC/unfilter/pixel loops and
around asynchronous inflation. Readers and abort listeners are released on
success and failure. Resource plans are payload accounting, not measured total
Worker heap/Wasm/CPU certification; platform decompressor allocations are not
controlled by the codec. The caller must choose a budget suitable for its runtime.

## Reference configuration

The canonical reference disables autodetection and consequently has no zlib/PNG
decoder. Its artifacts, flags and identity remain unchanged. A separate minimal
oracle builds the same clean pinned upstream with zlib/PNG enabled:

```
npm run reference:png
```

`compat/png-reference-pins.json` records the reviewed auxiliary artifacts,
configure flags, compiler, OS build, SDK zlib stub hash and header/runtime zlib
versions. The verifier checks these before comparisons and also verifies the
canonical reference identity. The build tool writes local metadata only; it does
not update the reviewed pins automatically. Toolchain reproducibility is not
certified. The initial auxiliary pin is Darwin arm64 only. Linux auxiliary
Native provenance remains work to complete; comparisons on other platforms are
explicitly declared not applicable, not successful.

## Evidence and remaining work

Each Node and local workerd/R2 path matches 956 complete raw outputs from the
auxiliary Native oracle: 900 format/depth/size/filter/Adam7/transparency cases
and 56 packed-padding cases. Test fixtures use three sizes, seven-byte IDAT
pieces and all standard legal color/depth pairs. R2 uses at most seventeen-byte
reads and seven-byte writes, verifies the committed result and staging cleanup,
and covers cancellation, insufficient budget, changed/same-content input
generation replacement and write failure. Unit checks cover owned snapshots,
bigint timestamps, pre-inflation budgets, CRC policy, truncated/excess inflation,
invalid row filters, cancellation and high-depth layout sizes.

The decoder API scope above is extended by the declared command path below.
Complete registry/format detection, APNG state, ancillary/color/ICC/EXIF/text metadata,
all malformed Native diagnostics, general trailing-packet behavior, production
resource measurements and Linux Native comparison remain incomplete. APNG control
chunks are rejected rather than silently treating animation as supported. No
conformant or bitexact capability certification is assigned.

## Declared PNG command path

The public media backend now accepts one explicitly declared PNG image2pipe
input and one output. For example:

```ts
await ffmpeg.exec([
  '-f', 'image2pipe', '-c:v', 'png', '-i', '/input/images.png',
  '-frames:v', '2', '-c:v', 'rawvideo', '-pix_fmt', 'rgba',
  '-bitexact', '-f', 'framecrc', '/output/frames.txt'
]);
```

Explicit -framerate input rates, supported single-stream maps, frame-count limits, overwrite
policy and bitexact/software headers are connected. Rawvideo encoding can write
rawvideo, framecrc or explicit image2pipe; opaque PNG packet copy supports
the same three output formats. Default image2pipe MJPEG encoding remains
unimplemented rather than silently choosing rawvideo. Copy
ignores output pixel-format preferences and does not inflate pixels. Its initial
dimensions are probed from headers; general malformed stream-info recovery is
not implemented. Decode supports the fifteen standard color/depth pairs at their
default formats. Color conversion currently uses the existing supported 8-bit
gray/RGB/RGBA/palette paths and fourteen output formats; high-depth, mono and
YA conversion extensions remain work to complete.

openPngStream scans chunk headers, validates extents and budgets, then reads one
owned packet. It never caches an entire multi-image input. It yields exact bigint
ordinals/timestamps, obeys bounded reads and closes at caller cancellation or
selected frame limits. Decode requires stable format/dimensions; changing decode
formats are rejected rather than silently publishing mismatched raw data.

The CLI uses Native's default unchecked PNG chunk-CRC policy, unlike the direct
API's strict default. Valid zlib/scanline bounds and resource checks remain in
force. IHDR/IDAT/IEND CRC-only mutations are compared for zero/two/all outputs;
copy retains the original encoded bytes. General err_detect policies and Native
malformed-input diagnostics remain unimplemented.

For CLI comparisons, build the independent CLI oracle:

```
npm run reference:png:cli
```

Its reviewed artifacts and provenance are in compat/png-cli-reference-pins.json.
The canonical reference and decoder-only oracle remain unchanged. The initial
CLI pin is Darwin arm64; other platforms are explicitly not applicable for these
Native comparisons until reviewed CLI provenance is added.

Each Node and local workerd/public R2 path matches 2,904 complete Native commands:
2,160 default-format decode/copy cases, 672 color-conversion cases and 72 CRC/copy
cases. Three independently colored source images, interlace on/off, three rates,
zero/two/all outputs, both header modes, raw/framecrc and supported image2pipe
outputs are retained. Explicit/default rawvideo encoder selection is covered.
RGB/palette transparency fixtures also require actual zero-alpha pixels. Color matrices keep scalar/default paths as separate
56-command assertions so the default five-second deadline is preserved.
Eight R2 controls cover pre-publication cancellation/write failure and changed
or same-content generation replacement for decode and copy. Existing output-group
uncertain-commit/recovery rules still apply; these are not tests of every commit
failure. Five additional unit assertions cover packet framing, physical read
bounds, no unrequested next image, cancellation, budgets and path rejection.

The command path reserves conservative frame/packet payload slots, a decompressor
chunk and optional framecrc header before input I/O. It is not a measurement of
production Worker heap, CPU, R2 operation limits or support for arbitrary image
sizes. PNG encoding, implicit format detection/registry completion, time/output
rate/filter options (including forced input -r), ancillary/aspect/color metadata, APNG and full malformed
recovery remain open. No Node process or Native oracle runs inside media execution.

## PNG encoder API

`encodePng(frame, options)` now returns one owned MediaPacket. It accepts gray
(gray8 alias), gray16be, ya8, ya16be, rgb24, rgb48be, rgba, rgba64be, pal8 and
monob. Packed rows may have positive stride padding; palettes use the existing
little-endian BGRA wire convention. Pixels, palettes and exact bigint timestamps
are snapshotted before asynchronous compression. Sequential monochrome preserves
unused bits; Adam7 packs visible bits and clears unused bits, matching Native.

Options require a trusted build-pinned `WebAssembly.Module`,
`reserveExternalMemory(bytes) => release`, `maxFrameBytes` and `maxPacketBytes`.
The compression-only zlib 1.2.12 module is built with
[the pinned offline recipe](../../../tools/codecs/zlib/README.md). Workers must
load it as a compiled Wasm module; the codec never compiles downloaded bytes or
invokes FFmpeg. ABI/import/memory checks do not attest arbitrary module provenance:
the runtime loader must verify the build artifact and supply trusted modules.

The encoder supports prediction 0/1/2/3/4/5 (none/sub/up/avg/paeth/mixed), default
paeth; monochrome always uses none. First rows with prediction use sub. Mixed
prediction includes the filter byte in signed-residual costs and preserves the
first candidate on ties. `interlace: true` enables all seven Adam7 passes.
`compressionLevel` defaults to -1; other signed32 integers clip to 0..9.
`dpi`/`dpm` (0..65536, mutually exclusive when nonzero), `sampleAspectRatio`
(inherited from frame metadata, otherwise 0/1) and inherited or explicit
`bitsPerRawSample` reproduce
pHYs and applicable sBIT headers. See [physical sample aspect](png-phys.md) for
output-geometry validation, command propagation and finite comparison scope.
Indexed output writes all 256 PLTE entries and all 256 tRNS entries if any alpha
is nonopaque. Output IDAT payloads are at most 4096 bytes.

Input storage must fit maxFrameBytes. Filtered rows larger than the fixed
1 MiB Wasm input window are snapshotted and fed in bounded segments without
flushing or restarting the deflater. The module retains its fixed 8 MiB memory.
Each wide row snapshot has a separate lease, released on success, cancellation,
source failure or early consumer return. Frame, packet and resident budgets
still apply; a row is no longer rejected solely for crossing the input window. Temporary leases cover owned tight input, predictor
rows, bounded output assembly/copy, headers/chunks and linear Wasm memory. The
caller accounts for incoming frame storage, trusted loaded modules/compiler
resources and retained returned packets. Linear/payload reservations are not a
measurement or guarantee of total isolate heap, native allocator retention,
CPU limits or production Workers capacity. Abort checks occur in row/pixel/CRC
loops and between bounded compression steps; all temporary leases release on
success, input failure, cancellation or output overflow. Unknown frame metadata
is rejected. Encoder frame color tags now accept `metadata.colorPrimaries`
(pinned AVColorPrimaries values 0–22 or 256), `metadata.colorTransfer`
(AVColorTransferCharacteristic values 0–18 or 256), and `metadata.colorRange`
(0 unspecified, 1 MPEG, 2 JPEG). Defaults are unspecified primaries/transfer and
range 0. QOI's `colorTransfer: 'linear'` remains an alias for numeric 8.

The encoder writes Native's `sRGB` intent 1 for BT.709 primaries with sRGB
transfer; otherwise a specified transfer writes `cICP` with RGB matrix 0 and
range 0 only for MPEG. Known primaries also write `cHRM`, and transfers with a
Native approximate EOTF gamma write `gAMA`. Chunks follow `pHYs` and precede
`sBIT`/palette data. Unspecified transfer omits `cICP` even when primaries or
range are specified. The sRGB shortcut ignores the range tag, matching Native.
Extended V-Gamut/V-Log value 256 retains Native's low-byte cICP serialization
and its negative-blue-coordinate rounding in `cHRM`. No pixel conversion occurs.
All color tags are snapshotted before asynchronous compression; invalid values
are rejected before taking memory leases.

Twenty-three primary values, nineteen transfers and three ranges compare 1,311
complete Native PNG outputs per Node and R2/workerd runtime. Ten wire formats
with four color profiles and Adam7 on/off add 80 comparisons per runtime,
including palette alpha, PQ, sRGB, DCI and extended V-Gamut/V-Log. The previous
60 linear-transfer compression comparisons per runtime remain. Unit controls
cover QOI-to-PNG pixels, metadata ownership and invalid pre-lease rejection.
These tests use the existing reviewed encoder reference without changing its
configuration or pins. PNG color metadata decoding is being integrated; see the
[decoder implementation status](png-color-decoder.md).
[CLI color options](png-color-options.md) now have a separate Native matrix;
ICC/EXIF/text side data and APNG encoding remain unimplemented. Reserved enum 0
from decoded cICP frames has a separate 30-output comparison per Node/R2
runtime; see [decoder color observations](png-color-decoder.md).

A third independent reference profile is built with
`npm run reference:png:encoder`, using the same pinned upstream and zlib 1.2.12
plus the rawvideo decoder needed to feed encoder tests. Its reviewed Darwin
arm64 identity is `compat/png-encoder-reference-pins.json`; the canonical,
decoder-only and CLI profiles remain unchanged. Other platforms' Native encoder
comparisons are explicitly not applicable pending reviewed provenance.

Each Node and R2/workerd path matches 1,674 complete Native PNG outputs: 1,584
format/size/prediction/interlace/compression/palette cases plus 90 physical/aspect/
significant-bit/clipping/default cases. R2 uses bounded 4096-byte reads/writes and
transactional publication; six cancellation, input-generation, budget and write
fault controls publish no output. Unit tests independently roundtrip every
encoder format, preserve owned clocks/input under caller mutation, check budget
and stride validation, and cover compression-module lifetime/ownership against
66 pinned native zlib stream hashes. The licensed base64 module and native-hash
test fixtures allow these unit tests without an ignored local build directory.

The command path below connects the encoder API to FFmpeg.exec. These
scoped comparisons do not certify general encoder compatibility or close APNG,
metadata, malformed-input, Linux oracle and production resource requirements.

## PNG command encoding

Configure the media backend with a trusted compiled module:

```ts
const backend = createMediaBackend({ png: { module: trustedZlibModule } });
const ffmpeg = new FFmpeg({ filesystem, backend });
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', '9x9',
  '-framerate', '30000/1001', '-i', '/input/pixels.raw',
  '-c:v', 'png', '-pred', 'mixed', '-compression_level', '9',
  '-flags', '+ildct', '-frames:v', '2', '-f', 'image2pipe', '/output/images.png'
]);
```

One explicitly declared rawvideo input or PNG image2pipe input can encode PNG
into image2pipe, rawvideo or framecrc. The latter two use the explicit PNG codec;
framecrc checksums the encoded PNG packets. Existing rawvideo/copy PNG input
paths still work without a zlib module. PNG encoding without configuration fails
before I/O; no module is loaded implicitly. The runtime loader must attest the
build-pinned artifact before supplying its compiled module.

Scoped options include frame counts, one matching video map, supported pixel
conversions, bitexact mux headers, prediction, compression, dpi/dpm, significant
bits, display aspect and codec flags ildct/bitexact. Private encoder integer
syntax currently uses signed decimal literals; pred also accepts the six named
methods. Display aspect currently accepts positive integer/colon/slash ratios
and is converted to reduced sample aspect using the frame dimensions. Codec
private option scopes are unqualified, :v, :0 or :v:0. Same-key flags append
signed operations; codec dictionaries use Native swap/remove/append replacement,
then stream filtering and canonical-key replacement before validation. An earlier
invalid private value replaced before encoder initialization is not evaluated.
Typed raw input -s/-pix_fmt override generic video_size/pixel_format regardless
of textual position; output codec/pixel/frame aliases use existing stream rules.

Encoder-native pixel formats pass through. Requested bgr24/bgra/argb/abgr select
rgb24/rgba as Native does. Supported conversion paths include existing 8-bit
packing/color changes plus visible monob input expansion to gray/RGB/alpha/planar
storage. Packed row padding and unused trailing monochrome bits do not become
pixels. Monochrome output conversion remains incomplete;
[monob-to-YUV input conversion](monob-yuv.md) now has a verified same-size scope.
Further high-depth format negotiation/conversions, general filter/time/
output-rate synchronization, input decoder-rate overrides, multiple streams,
dynamic behavior beyond [scoped PNG reconfiguration](png-dynamic.md), ancillary metadata and default format inference
remain work to complete. Declared raw input must contain whole frames.

The command planner reserves an explicit pipeline payload allowance, the fixed
Wasm allocation and encoder temporary leases under ResourceContext before output
publication. Reads stop at the requested frame boundary, with the first frame
still probed for zero-output requests. Output-group commit/abort, generation
pinning and overwrite policy use the existing VFS lifecycle. These bounds do not
certify total production heap/native retention, CPU or R2-operation limits.

Each Node and R2/workerd path matches 572 complete commands against the preserved
encoder oracle: 360 raw input cases, 40 PNG-to-PNG cases, 90 header/default/clipping
cases, 70 scalar/default pixel negotiations, nine codec dictionary sequences and
three raw/output alias cases. Six R2 fault controls publish no output. Eight
additional canonical Native assertions compare 48 monochrome conversion outputs
across eight targets, three sizes and scalar/default arithmetic. Five unit
assertions cover option resolution, pre-I/O refusal, trusted configuration
snapshot, requested-frame reads and padded monochrome expansion. No old contract
is removed or promoted to complete conformance.

## Additional default encoder negotiation

The declared raw-to-PNG command path now selects RGB24 for bgr24, the four
unused-byte RGB layouts (rgb0/bgr0/0rgb/0bgr), rgb555le/rgb565le/rgb444le, gbrp,
yuv420p/yuv422p/yuv444p, nv12/nv21 and rgb8/bgr8/rgb4_byte/bgr4_byte; alpha
bgra/argb/abgr and yuva420p select RGBA. Existing supported encoder-native formats
continue to pass through. Conversion uses the selected arithmetic profile and
its explicit state/frame budgets before opening raw virtual files.

Unused packed bytes do not become alpha. The eight-bit fixed color tables
preserve Native's destination-dependent packed-word arithmetic, including carry
between components for high rgb4_byte/bgr4_byte input indices. This differs from
the BMP palette's word order and is tested across all 256 input byte values.
Seven RGB/alpha/planar layouts are supported for these input packings; unused-byte
RGB input also converts to gray and now has a separate verified
[forward YUV scope](padded-yuv.md). Conversions into these eight new packing
formats remain incomplete. [Systematic gray/YUV conversion](systematic-yuv.md) now has a separate
verified command/API scope. No input
bytes are silently masked to make the high-index comparisons pass.

Twenty-two additional source formats exercise three sizes, scalar/default
arithmetic and sequential/Adam7 PNG output. Each Node and R2 path matches 260
complete PNG outputs. Four aligned even-height default aarch64 NV12/NV21 cases
retain the existing [inverse conversion diagnostic](pixel-inverse.md) and are
explicit refusals, not successful output comparisons. Scalar cases remain strict
byte comparisons. This wave retains the declared profile guard and does not
claim fresh instability measurements for the auxiliary encoder binary. Raw
preflight refuses the guarded profile before opening a virtual input/output.

Separately, 240 canonical Native raw-output comparisons cover padded input
strides, two sizes and scalar/default RGB/alpha/planar outputs (plus gray for
unused-byte RGB). R2 executes 112 additional full raw-output commands across all
eight new packings and seven RGB layouts. Three unit assertions cover defaults,
owned padded storage, opaque alpha and destination carry. These payload/runtime
checks do not close full color-space, scaling/filter, metadata or production
resource certification.

The progress manifest now explicitly marks those eight packing formats partial.
Existing monob support, previously annotated only through codecs, is also marked
partial using its existing registered Native/API/Workers evidence. This corrects
feature tracking; it adds no conformant or bitexact certification.

PNG input can now omit `-f` or explicitly use `-f png_pipe`. Automatic
recognition uses the pinned img2dec.c eight-byte PNG signature, with bounded
reads, prompt cancellation and reuse of the accepted input handle. A signature
match alone does not validate the subsequent PNG headers or compressed data.
The existing declared image2pipe decoder/copy scope applies; this does not add
input seeking, timestamp flags or arbitrary image sequence patterns.

The auxiliary pinned CLI reference does not include png_pipe. Consequently the
new transport tests compare all complete output bytes against its declared
image2pipe PNG input, rather than claiming a Native automatic-probe comparison.
Both new routes cover all 15 color/depth pairs, sequential/Adam7 frames, three
rates, raw/copy codecs, rawvideo/framecrc outputs, frame limits and bitexact flags
(4320 outputs per Node/workerd runtime). Four real Node launcher cases and
sixteen R2 publication fault controls supplement the matrix. These scoped
checks do not certify full PNG or demuxer conformance.

Input `-r` now separates demux timing from the decoder override. Explicit
image2pipe/png_pipe/rawvideo formats receive typed rates after generic
`-framerate`, while auto-probed PNG retains its generic/default demux rate.
Only matching video stream selectors force the decoder clock; packet copy
rescales the original packet timestamps and durations into the output clock.
Invalid rates and unsupported selectors refuse declared commands before I/O.

The rate matrix covers six option orders/selectors, all fifteen PNG color/depth
pairs, both interlace modes, three input routes, raw/copy output, frame limits
and bitexact flags (12960 complete outputs per runtime). Thirty-six real Node
launcher commands and sixteen R2 fault controls supplement the matrix. The
reference still lacks png_pipe: explicit transport
comparisons use its image2pipe rate, and automatic-route comparisons construct
equivalent decoded clocks or original copy timestamps with an output rate.
These are complete-output checks, not a direct Native auto-probe assertion.
RAW-to-PNG encoding additionally covers five overrides, including unmatched
selectors, with sequential/Adam7 output and framecrc limits (60 additional
complete Native outputs per Node/workerd runtime). PNG input seeking and timestamp flags remain incomplete.

PNG output now composes the shared `-r`, `-fpsmax`, `-fps_mode` and
`-enc_time_base` parser, encoder clock and bounded synchronization component.
Decoded/raw input may duplicate or drop frames and flush retained payloads;
packet copy keeps original timing and does not invoke frame synchronization.
Frame limits apply to emitted frames, and sync history is disposed on every
output exit path. Framecrc durations use the shared mux duration inference.

Ten clock profiles cover all fifteen PNG color/depth pairs, mixed sequential
and Adam7 frames, raw/copy/PNG output, three muxers and three frame limits.
Additional png_pipe/automatic-route and input-rate overrides plus RAW-to-PNG
encoding total 5220 complete output comparisons per Node/workerd runtime.
The equivalent Native image2pipe commands retain the existing probe limitation:
automatic forced decoder rates use an explicit equivalent clock, `demux`
encoder timebases are bound to the original demux rate, and copy timing uses
an equivalent output rate (without the conflicting Native fpsmax option).
This is output equivalence, not a direct Native automatic-probe assertion.
There are 120 actual Node launcher cases, four Native invalid-clock refusals
per runtime, twelve synchronized R2 publication fault controls and one unit
pre-I/O invalid-clock group. Input seeking, copyts, temporal filters and
production conformance remain incomplete.

PNG accepts output `-ss`, `-t`, `-to` and input `-t`/`-to`. Signed output
starts retain Native rounding and synchronization origins. Decoded input
duration zero disables that input trim, while copy input duration zero emits
no packets. Output deadlines remain separate from rounded decoded-frame
selection, and copy selection uses original packet DTS/PTS plus the output
origin. Skipped decoded frames still pass through validation/conversion;
encoding and writing apply only to selected frames. Input `-ss` and global
copyts/start-at-zero settings are still explicitly unsupported.

Sixteen time settings cover all fifteen PNG color/depth pairs, three codecs,
three muxers, limits, mixed sequential/Adam7 frames, transport/input-rate
variants and RAW-to-PNG output. Node/workerd each match 8352 complete
Native-equivalent outputs, with 192 real Node launcher cases. Twenty-four
invalid-time requests per runtime match Native exit codes, and twenty-four
R2 fault controls publish nothing. Automatic-route comparisons retain the
explicit equivalent image2pipe oracle limitation described above. These checks
do not establish input seeking, arbitrary metadata/error behavior, temporal
filter support or complete PNG/production conformance.

The Node launcher accepts `--png-zlib-wasm <path>` before its `--` separator.
Supply the raw Wasm artifact from the pinned zlib build, for example:

```sh
npm run ffmpeg -- --root ./media --png-zlib-wasm .build/codecs/zlib/verified-build/edge-zlib.wasm -- -f rawvideo -pixel_format rgba -video_size 9x9 -framerate 25 -i /input.rgba -c:v png -frames:v 1 -pred mixed -compression_level 0 -f image2pipe /output.png
```

The Node-only loader reads at most the pinned length plus one byte, requires a
regular file of the exact pinned size and SHA-256 from
`tools/codecs/zlib/inputs.json`, and compiles only after verification. It passes
that trusted module to the existing budgeted PNG backend. Module identity is
verified on every launch, including cached launcher bundles. Test fixtures are
never an implicit runtime fallback; reproduce the artifact using the zlib build
instructions. Workers continue to receive a compiled module from their runtime.

Real CLI verification adds 138 complete Native-equivalent PNG outputs across
all ten raw encoder pixel formats, forty decoded-wire/interlace cases, output
clocks, time selection and explicit/automatic PNG input. Negative controls reject
wrong-size/modified/directory modules before media I/O and recheck modified
module bytes after a successful cached launch. These loader checks do not add
new codec conformance or production resource certification.

## Linear filter and final size integration

PNG command execution now connects the shared bounded linear filter planner and
final output size. See [PNG filter evidence](png-filter.md) for the fifteen-format
comparison matrix, launcher checks, publication controls and remaining limits.

## Input seeking and timestamp preservation

Input -ss and copyts/start_at_zero now compose bounded Native parser/index state
with existing output clocks, durations and filters. See [PNG seek evidence](png-seek.md)
for the dedicated file/png_pipe oracle, finite comparisons and platform limits.

## LOCO decoder transform

IHDR filter method 64 now accepts the pinned decoder's LOCO inverse reversible
transform. Noninterlaced rows add the middle component to the first and third
components with byte/word wraparound. The predictor history stays in the encoded
color space; an extra owned row separates output conversion from prediction.
That row is included in the resident budget before decompression. Sixteen-bit
arithmetic reproduces the pinned little-endian Native word additions even
though returned PNG pixel layouts remain big-endian. Other host arithmetic
profiles have not been established. The pinned decoder does not apply this
transform to Adam7, and the implementation retains that behavior, including
its effects on grayscale, indexed and alpha-bearing wire types.

Node and actual workerd/R2 each compare 900 complete Native raw outputs:
fifteen legal color/depth pairs, three geometries, all five scanline predictors
plus a mixed profile, sequential/Adam7, supported transparent keys/palettes,
and nonzero packed tail bits. The real Node launcher compares another 135
commands across all fifteen wire types, actual file image2pipe/png_pipe/auto
routes and raw/PNG/copy outputs, with two changing-geometry/interlace packets.
Five R2 failure controls require no published output. Six units cover predictor
history, 16-bit carries, transparency after reconstruction, precise additional
row budgets, ownership/exact clocks and cancellation.

These are current Darwin comparisons; fresh Linux execution is pending.
Unsupported IHDR methods remain explicit errors. LOCO encoding, APNG,
arbitrary ancillary metadata, full malformed-input parity and production
resource certification remain incomplete.

## Wide encoder rows

The library encoder and deflate adapter accept rows across the fixed Wasm input
window using the same pinned module and zlib recipe. Node and actual workerd/R2
each match 80 complete Native PNG outputs: nine byte/wide/indexed encoder
formats, widths immediately below/above the filtered 1 MiB boundary, two rows,
three sequential predictor/compression profiles and Adam7, plus two RGBA64 sequences
requiring three input segments with different row-end offsets. Node also checks
padded borrowed input; R2 checks transactional publication and zero live leases.
Six R2 fault cases cover cancellation, changed/replaced source generation,
write failure, packet budget and wide-snapshot lease refusal. Six adapter units
cover one/two/three input windows, caller mutation after first output, exact
peak leases, early return and cancellation.

These comparisons are current Darwin evidence; fresh Linux execution remains
pending. Native zlib and Wasm artifact pins are unchanged. The Node launcher
and command backend retain their separately configured frame/buffer budgets;
this library improvement does not enlarge those defaults or certify production
Worker heap/CPU capacity.

Large Node CLI inputs can now use the explicit
[launcher resource limits](cli-execution.md#node-launcher-resource-limits).
The PNG command path derives its framing and decoder chunk-count bounds from
the permitted packet bytes (twelve bytes per chunk envelope), retaining the
codec's 1,048,576-chunk cap. This lets the command decoder read its own
large 4096-byte-IDAT encoder output. Library decode defaults and explicit
chunk limits remain separate. Node/R2 each match nine Native commands with
5,000 extra empty IDAT chunks across gray, RGB and RGBA64 inputs and
raw/PNG/copy output. Chunk metadata remains separately count-bounded;
this is not a complete malformed-input or production resource certification.

[Significant PNG precision](png-sbit.md) now follows sBIT parsing, transparent
alpha, decoder worker context and first-selected-frame encoder initialization.
Input worker profiles and metadata-only versus transforming filters have
separate scoped comparison evidence; general color metadata remains incomplete.

The independent [PNG filter reference](png-filter-reference.md) now provides
direct Darwin copy-filter comparisons across all fifteen wire types. The
separate Linux profile candidate still requires execution and artifact review.
