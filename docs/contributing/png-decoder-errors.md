# PNG IHDR decoder errors

Declared PNG image streams recover after packets with Native-defined IHDR
rejections for dimensions, bit depth or compression method. The gate follows
`decode_ihdr_chunk` in the pinned pngdec.c. It does not turn resource failures,
unsupported owned formats or arbitrary malformed chunks/rasters into soft
errors. The existing strict parser still requires complete PNG chunk framing.

`-xerror` stops at the first rejected packet with status 183. Otherwise decoded
frames retain original packet timestamps; the existing synchronizer keeps VFR
gaps and duplicates the preceding frame for CFR sinks. Error-rate accounting
uses failed/(accepted+failed) and the shared Native float32 option parser.
When that ratio exceeds the threshold, status 69 follows output publication.
Good output remains available on these intentional error exits.

A nonempty stream with no accepted frame still creates a zero-byte output file:
its status is 69 for an exceeded error rate, otherwise 183 because no encoder
format was established. A genuinely empty declared image input returns 234
without creating output. Cancellation, storage and generation failures abort
staging, including while preparing a zero-byte error output.

Copy keeps every original packet, ignores decoder error policy and probes ahead
for dimensions after a rejected header, bounded by Native's default 5 MB probe
byte cap. General probe-duration and seek composition remain incomplete.
Failed packets advance logical decoder worker slots; this creates no threads.

Finite Native comparisons include leading/intermediate/trailing/all-bad packets,
width/height/depth/compression failures, distinct good RGB samples, raw/PNG/copy,
framecrc/image2pipe and error policies. Node and actual workerd/R2 compare all
output bytes, status and publication. The real launcher compares actual Native
and Edge file presence, including empty files, bytes and status. The reviewed
PNG filter oracle supplies file protocol and PNG encoding; its full pin is
verified before and after. Worker encoding uses the pinned portable zlib Wasm;
Native is never a runtime fallback.

R2 fault controls cover write/cancel/commit/source-change/replace for normal
recovery and early zero-byte output preparation. Owned unit guards keep budget
and unsupported filter refusals fatal and roll back previously staged frames.
These finite cases do not certify arbitrary metadata/context interactions,
APNG, malformed raster/decompression recovery, seek/frame-limit error ordering,
all protocols or production/cross-platform behavior.

## Definite zlib failures

The CLI also recovers definite zlib failures for canonical IHDR/IDAT/IEND
packets: header check bits, compression method/window, a complete preset
dictionary request, reserved initial block type and inconsistent stored-block
LEN/NLEN. The seven-byte prefix can span IDAT chunks, including empty chunks.
This check does not decompress pixels and leaves incomplete prefixes, unknown
critical/ancillary chunks and general deflate/truncation behavior to the owned
decoder. It does not certify every compressed-data failure.

The owned decoder validates packet/frame/inflated/resident/cancellation limits
before throwing the distinct `PngDataError`. That error includes an owned
parameter description, without pixel planes. The CLI catches this type alone;
resource and unsupported-format errors still abort staging. `-xerror` exits 187
for the zlib rejection, matching Native's external-library error, rather than
the IHDR rejection's 183.

Even if no pixel frame survives, these packets can establish the output format.
The EOF path uses only the validated parameter description, creates framecrc
headers when requested, and emits no encoded frame. It returns 69 when the error
rate exceeds the threshold and 0 otherwise. Leading xerror still publishes an
empty file and exits 187. Truly empty input and all-rejected IHDR packets retain
their separate initialization behavior described above.

Native Node/workerd/R2/launcher cases cover RGB/RGBA, split IDAT, good/bad packet
positions, raw/PNG/copy, error policies, framecrc/image2pipe and file publication.
Fault controls check both normal recovery and empty-output preparation. Owned
unit controls check typed errors, resource/cancellation precedence, staged
rollback and classifier exclusions. Generic zlib errors are never inferred from
host exception message strings.

## Portable Native inflation

The CLI now sets the codec's explicit `nativeInflate` option. A portable bounded
RFC 1950/1951 decoder handles stored, fixed and dynamic Huffman blocks without
calling a host decompression API. The strict owned API keeps its existing
behavior by default. The Native option can accept a missing checksum or an
unfinished compressed stream only after every visible scanline byte has been
restored. Trailing compressed bytes are ignored after stream completion;
extra expanded bytes are included in checksum and budget accounting but never
become visible pixels. An incomplete visible raster still fails and aborts
staging. No unspecified pixel tail is generated.

The decoder keeps a 32 KiB history and small canonical Huffman tables. At least
36 KiB of working storage is included in resident accounting; the existing
larger configured decompression window remains reserved when requested.
Expanded bytes, including ignored ones, must fit `maxInflatedBytes`.
Cancellation checks run during block and output processing. Invalid Huffman,
length/distance or checksum data produces `PngDataError`, and the CLI uses the
same external-error187 and EOF publication policy as for header zlib failures.
Resource and incomplete-raster refusals stay separate.

Recovery decodes each accepted packet once and caches only its owned frame for
the normal output loop. Failed packets advance decoder slots and reached color
state; existing header rejection, timestamp gaps, copy and output transaction
handling remain connected. No-frame output still uses validated parameters
without pixel planes.

Native comparisons cover missing footer bytes, unfinished stored data, trailing
compressed data, extra expanded data, bad checksums and late reserved/stored
block failures. RGB/RGBA and byte-split IDAT are compared on Node, workerd/R2 and
the launcher, with actual output file presence and fault rollback. Owned tests
compare all 15 PNG wire formats, interlace and legal transparency under three
compression profiles with the independent strict decoder. A separate vector
asserts a real dynamic block and wraps the 32 KiB history. These tests also
assert that the Native path never calls `DecompressionStream`.

This is finite compatibility evidence. Arbitrary invalid Huffman/window cases,
partial visible rasters, unknown chunks, APNG, failed-frame metadata/context
composition, seek/frame-limit error ordering, CPU/runtime certification and
production/cross-platform completion remain unverified.

## Huffman boundary decisions

The portable Native path now follows the pinned zlib 1.2.12 table-count and
bit-availability decisions. Dynamic distance counts above 30 are rejected.
An empty distance table waits for its one-bit invalid entry before failing;
repeat code 16 waits for its two extra bits before checking for a predecessor.
Thus an unfinished stream can still return its already complete visible raster
when those required bits have not arrived.

Empty code-length tables have a distinct zlib behavior: CODELENS consumes their
one-bit zero entries rather than immediately rejecting the table. A short input
can therefore end before all lengths are populated, while enough zero entries
reach the missing-end-code check and fail. The implementation preserves this
behavior explicitly; it does not infer it from exception messages.

Hand-packed streams place these decisions after a complete stored raster.
Paired EOF/extra-bit fixtures end exactly at the unresolved code. Native tests
also cover excessive distance counts, oversubscribed/incomplete tables, repeat
overflow, missing end codes, invalid fixed literal/distance symbols and a
history distance beyond produced bytes. RGB/RGBA, byte-split IDAT, packet
positions, raw/PNG/copy, error policies and output publication are compared on
Node/workerd/R2/launcher. Owned guards confirm that neither budget failures nor
an incomplete visible raster are converted into these recoverable errors.

The adaptation and the retained zlib license are recorded in
`packages/avcodec/NOTICE-PNG` and `COPYING.zlib`. General small-window history,
arbitrary damaged streams, failed-frame metadata, seek and production/runtime
certification remain incomplete.

## Aspect state reached before a decode error

A `pHYs` chunk before damaged compressed data still updates Native's sample
aspect ratio. The command path now keeps that reached decoder state after the
packet fails. It also records stream-info SAR at the first packet that
establishes a decoder format, even if no pixel frame is returned. A later good
frame cannot replace that stream-level probe value merely because it was the
first successful decode. An unset stream SAR continues to use reached frame state; zero and invalid
`pHYs` values retain their separately tested reset/normalization behavior.

Native comparisons cover bad initial packets, later aspect changes, known and
unknown probe values, zero/invalid denominators and signed overflow, scaling,
output trimming, RGB/RGBA, raw/PNG/copy and error policies. Logical decoder
profiles 1/2/16 include enough frames to reuse their slots. Node, actual
workerd/R2 and the real launcher compare complete bytes, status and output
publication; the launcher checks actual Native file presence. R2 fault controls
also cover preparing an output with only failed-frame parameters.

Only state that the owned decoder has demonstrably reached is retained. Resource
and unsupported owned-format failures remain fatal and abort staging. Arbitrary
chunk ordering, failed metadata/ICC composition, seek/frame-limit error ordering
and full production/cross-platform conformance remain incomplete.
