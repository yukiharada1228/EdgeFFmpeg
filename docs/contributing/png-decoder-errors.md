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
