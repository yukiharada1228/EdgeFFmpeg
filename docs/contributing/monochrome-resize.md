# Packed monochrome input resizing

`resizeVideoFrame` and `pixelResizeStateBytes` now accept `monow` and `monob`
input for fixed-default bicubic output to gray, RGB24/BGR24, RGBA/BGRA/ARGB/ABGR,
GBRP, YUV444/YUV422/YUV420/YUVA420 and NV12/NV21. The destination must be explicit;
packed monochrome output quantization is not implemented. Existing byte-format
resize behavior and the default API budget/storage/ownership rules are retained.

The component kernel reads visible bits directly from packed rows, applies the
source polarity and preserves Native's 16383 white level before the horizontal
14-bit filter/shift-13 stage. It does not first quantize the input into gray8.
Neutral chroma and opaque alpha remain constant. Default gray/RGB range stages
follow the pinned Native arithmetic, including limited-to-full luma treatment;
YUV luma retains its monochrome endpoint model. Axes and row workspaces reuse the
existing bounded bicubic machinery. Input padding/tail bits are ignored; returned
planes and clocks are owned. General range/matrix/profile and scaler conformance
are outside this measured scope. See packages/swscale/NOTICE for adapted source.

PBM decoding to these byte formats now binds output width/height to the first
actual decoded frame, matching Native encoder/filter initialization. Subsequent
P1/P4 frames with different dimensions resize into that output geometry. This is
different from packet-copy stream-info dimensions, which can reflect later probe
headers. Native packet clocks, default synchronization, error policy and final
source-generation fences remain in place. Packed monow/P4 output with changing
size still fails explicitly until its output quantizer is implemented. Explicit
PBM filter commands are also separate work.

Canonical comparisons match 336 direct API outputs per Node and workerd/R2
runtime: two polarities, six geometries, scalar/default arithmetic and fourteen
targets. PBM CLI comparisons match 1,008 complete outputs per runtime across four
changing-dimension sequences, P1/P4 inputs, scalar/default arithmetic, three
muxers and one/two/unrestricted frame limits. Six API and four CLI R2 failure controls
publish no output or staging residue. Three units cover endpoints, neutral
chroma/opaque alpha, padding/tail invariance, owned clocks/data/metadata and
budget/storage/cancellation preflight. These are scoped results, not global
Workers resource or full FFmpeg compatibility certification.
