# QOI packet and finite stream APIs

`@edge-ffmpeg/avcodec` exports `encodeQoi`, `decodeQoi`, `inspectQoiHeader`,
`QoiError` and their option/header types. `@edge-ffmpeg/containers` exports
`openQoiStream`, `QoiStreamError` and `QoiStreamOptions`. These are library APIs. The public FFmpeg command frontend now routes the
[declared finite QOI command scope](qoi-cli.md).

The codec accepts RGB24 and RGBA frames. Encoding reads only visible bytes from
positive padded strides and follows the pinned Native encoder's run, index,
signed-eight-bit difference, luma and literal choices. Decoding owns a tight
pixel plane, including transparent initial-index entries and modulo-byte
arithmetic. Packet/frame timestamps use copied rational objects. Color-space
byte 1 maps to `metadata.colorTransfer = 'linear'`; byte 0 leaves the transfer
unspecified. The encoder accepts that metadata key only. The Native comparison
sets `-color_trc linear` on the raw input: setting it only on the output does
not change the pinned encoder context and is not equivalent evidence.

Codec callers supply positive signed-32-bit `maxFrameBytes`, `maxPacketBytes`
and `maxResidentBytes`. Dimensions are checked conservatively before allocation.
Encoding budgets input storage, a packet capacity bounded by the smaller of the
worst-case encoded size and packet limit, and the fixed index state. A returned
packet view retains that bounded owned allocation. Decoding budgets its input,
owned tight plane and fixed state. Unknown metadata, unsupported formats,
invalid strides/clocks and exhausted limits are rejected. Cancellation is
checked before allocation and within pixel loops.

By default the decoder requires the standard signature, channels, color-space
byte, eight-byte end marker and exactly completed raster. It rejects trailing
payload and overlong runs. Native can accept malformed/truncated packets with
unspecified tail pixels; producing those pixels is not supported or certified.
The explicit `nativeFraming` decode option, selected by the CLI, mirrors Native
framing only when every visible pixel is recovered. See
[qoi-decoder-errors.md](qoi-decoder-errors.md) for the packet read gates and
finite Native comparisons.

`openQoiStream` scans finite range-readable inputs in pages of at most 64 KiB
and the requested read bound, then copies one independently owned packet. It
retains the rolling 64-bit parser state across packets, assigns duration 1 with
the selected reciprocal frame rate, and emits an EOF tail for decoder validation.
Packet/frame limits and cancellation are explicit. A caller remains responsible
for reserving the packet plus bounded read-page storage. R2 reads retain the
existing accepted-generation checks; the parser performs no output publication.

At the packet/parser checkpoint, local darwin-arm64 verification passed 83 tests. Node and actual workerd each
compare 336 complete Native encoder packets and decoded planes, covering both
formats, transfer flags, padding, seven pixel patterns and run boundaries.
Parser comparisons cover three rates, five Node read-page sizes and three R2
page sizes with complete Native packet hashes and clocks. Workerd/R2 controls
reject changed input bytes, same-byte object replacement and cancellation.
Unit checks cover every opcode, malformed/budget/ownership controls and short
range reads. Full unit validation passes 3,117 tests, with 11 platform exclusions;
complete type checking, declaration emission, lint, package boundaries and
capability regeneration also pass. The first test attempt is retained under `.build/qoi`: its linear
Native option was incorrectly output-scoped, and one handwritten run fixture
had a wrong count. Corrected comparisons preserve all cases.

General QOI CLI timing/filter behavior, automatic probing, files/image patterns,
malformed parity, complete resource/runtime certification and full FFmpeg
compatibility remain unfinished. See package notices for the LGPL adaptation provenance.

Finite concatenated QOI input can change dimensions and RGB24/RGBA layout.
The command backend retains the first negotiated output dimensions and format,
rebuilds its bounded linear filter plan when input geometry or layout changes,
and releases superseded plans. Explicit output size, filters and strict pixel
conversion policy carry into reconfiguration. Encoder transfer tagging retains
its existing first-selected-frame behavior. Packet copying retains packet bytes.
Native comparisons include alternating dimensions/layouts, time selection,
input-rate override, empty output and output rate changes on Node, workerd/R2
and the real launcher. This does not establish arbitrary graph or malformed
stream conformance.
