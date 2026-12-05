# Packed RGB output and BMP bitfields

The declared little- and big-endian RGB555/RGB565/RGB444 layouts now participate in
bounded linear negotiation, default bicubic RGB resizing and RGB-to-packed
conversion. RGB inputs include declared 8-bit interleaved RGB/BGR, alpha/padded layouts and
planar GBR, plus the six packed layouts. Packed input can resize to the
supported interleaved/planar RGB targets. Packed-input resizing to palette/YUV and other interpolation paths remain
explicit refusals. Fused packed-output ingestion is described below.

Packed input expands components by left shifts before Native Q6 YUV ingestion.
Resizing retains coefficient precision through chroma/luma filtering and uses
Native's ordered output dither tables; it does not materialize a byte-rounded
RGB intermediate. Default depth-reducing conversion also uses this path even
when dimensions do not change. RGB444-to-RGB555 uses Native's bit replication;
RGB444-to-RGB565 instead uses its generic filtered path. Same-format identity
operations preserve unused bits and return owned storage. Filter axes and
workspace remain covered by frame/state preflight limits. Packed ordered dither
has no persistent error-diffusion state.

BMP bitfield compression at 24-bit and 8/4/1-bit palette depth ignores mask
values as Native does. At 16/32-bit depth, masks use zero-padded packet reads and
need not precede the pixel offset. The existing Native-supported masks select
the corresponding layouts. Unknown masks are decoder failures with Native
status 234 under xerror, rather than SDK implementation refusals. Normal decoder
recovery, error-rate status ordering and partial/empty publication still apply.

Comparisons cover all three packed output formats, fourteen declared RGB input
layouts, unchanged odd/even geometry, up/down scaling including 16x16 input,
scalar/default arithmetic, raw output and framecrc. Frame-operator compositions
include flip, transpose and negate. Separate BMP cases cover ignored masks,
known/unknown/overlapping masks, alpha headers, masks overlapping pixels,
truncation and changing decoded formats, with ordinary/xerror/error-rate/empty
and scaling controls. Node, actual workerd/R2 and the real launcher compare
complete status and bytes. R2 write/cancel/commit/source-replacement controls
verify atomic publication. Existing exhaustive 65536-word input-conversion
checks remain in place.

This is finite default-path evidence, not general scaler/color-matrix, malformed
BMP, distributed execution, production resource or cross-platform certification.
Other pixel layouts, non-default interpolation and complete error/stderr parity
remain unfinished.

Big-endian RGB555/RGB565/RGB444 use the same fixed-point color stages with
explicit byte-order reads and writes. Same-depth endian exchange follows pinned
`swscale_unscaled.c` packed `bswap_16bpc`, preserving unused bits and returning
owned tight rows even when input rows contain padding. This exchange has no
filter state and polls cancellation. Raw input/output conversion and default
bicubic resizing are compared across endian pairs and default/scalar profiles.
Additional direct Node/workerd conversions cover every 16-bit input word across
fourteen RGB/gray/YUV destinations. This does not certify arbitrary image-codec
negotiation or unsupported fused/interpolation paths.

Packed BGR555/BGR565/BGR444 now support both byte orders through the same
bounded paths. Color extraction and packing follow each layout's red/blue bit
positions while ordered dither remains associated with the color channel.
Unscaled RGB444-to-BGR555 and the reverse color order use the generic filtered
path because the pinned direct-converter table has no matching converter.
Same-depth RGB444/BGR444 exchange follows `rgb12tobgr12` exactly, including
the contribution of unused high bits to the resulting low component; these
bits are not normalized away before exchange. Same-color endian swaps still
preserve the complete word. Exhaustive cross-layout tests include all 65,536
words through every one of the twelve packed destinations, in Node and
workerd with scalar/default arithmetic. These remain finite raw conversion
and RGB resize claims. Other codec negotiation and color paths remain open.

Packed RGB/BGR image encoder negotiation now includes all twelve declared
layouts. PNG and QOI choose RGB24; BMP chooses the matching bit depth in RGB
little-endian, as selected by the pinned encoder format list. PNG/QOI raw input
can use default selection, an explicit packed output request, sizing or a
packed format filter. BMP decoded input can request these packed formats or
produce them through filters before BMP encoding. Strict `-pix_fmt +` and
`+FORMAT` retain the existing no-auto-conversion rules and Native failures.

These paths compare exact encoded bytes and framecrc, exit status and output
publication across Node, actual workerd/R2 and the real launcher. PNG uses its
reviewed auxiliary encoder pin over pipe input; QOI/BMP use the canonical
reference. Source/pin checks run before and after comparison. R2 write,
cancellation and source mutation/replacement controls exercise rollback. Raw input to BMP encoding is connected by the [raw BMP path](raw-bmp.md);
this does not certify general
codec negotiation, arbitrary graphs or full error/production behavior.

Fused packed outputs now accept the declared gray, monochrome, palette, wide
RGB and YUV sources, with independent chroma axes and Native fast-path
selection. See [raw BMP evidence and thread profiles](raw-bmp.md). General
color contexts and packed-input-to-palette/YUV resizing remain unfinished.
