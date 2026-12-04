# Systematic byte palettes to gray and YUV

`convertVideoFrame` now accepts rgb8, bgr8, rgb4_byte and bgr4_byte input for
gray, yuv444p, yuv422p, yuv420p, yuva420p, nv12 and nv21 output. The ordinary
rawvideo command path connects the same conversions to rawvideo and framecrc:

```ts
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', 'rgb8', '-video_size', '16x16',
  '-i', '/input/pixels.raw', '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p',
  '-f', 'framecrc', '/output/frames.txt'
]);
```

These are the default Native BT.601/full-RGB-to-limited-YUV palette semantics.
The fixed table's RGB entries are evaluated before destination RGB word wrapping.
Native rounds and clips each Y/U/V palette entry to eight bits before chroma
filtering. Thus rgb4_byte index 255 converts to Y=255/U=0/V=255, whereas its
intermediate RGB24 word is [225,29,0]. Going explicitly through RGB24 is a
different operation. No input byte is masked to its nominal low nibble to make
tests pass; all 256 values follow the fixed reference behavior.

Grayscale expands the quantized limited-range luma using the existing Q7 range
transform. Chroma uses the full input width, not the packed-RGB two-pixel-average
path, with the existing Native bicubic coefficient generation and bounded row
buffers. YUV alpha is opaque for these formats, independently of high-index
carry in RGB/alpha output words. Positive input stride padding is ignored;
the output owns disjoint planes in one allocation and copies the exact bigint clock.

The API requires `maxFrameBytes`; `pixelConversionStateBytes` computes the
separate chroma payload requirement before allocation. Callers must compare it
against their state/resident budget and supply `maxStateBytes` as appropriate.
Gray and unresampled 4:4:4 need no chroma state. Cancellation, malformed storage
and insufficient frame/state budgets fail explicitly. The Core command planner
adds these bounds to its pipeline budget and uses existing VFS generation pinning
and output-group commit/abort. This payload accounting does not measure total
Worker heap, native allocator retention, CPU or R2-operation cost.

Evidence uses the reviewed canonical Native reference; no PNG auxiliary oracle
or Native codec process is needed in the media runtime. Direct API comparisons
cover 224 complete raw outputs across four sources, seven targets, four odd/even
sizes and scalar/default profiles, including padded rows and all byte indices.
Node and R2/workerd each compare 448 complete raw/framecrc command outputs.
Sixteen R2 cancellation/write/source-generation controls publish no output and
leave no staging objects. Unit checks cover the unclipped palette distinction,
opaque alpha, exact clocks, ownership, state/frame preflight and cancellation.
Direct gray-to-PNG image2pipe/framecrc output additionally matches 64 complete
commands on each Node/R2 path against the separately pinned auxiliary PNG encoder
oracle. Those Native PNG comparisons are Darwin arm64 only; other platforms are
explicitly not applicable pending reviewed provenance. RGB/alpha/planar palette-
word behavior and existing PNG defaults retain independent regression coverage.

This does not add conversion into systematic formats, alternate matrix/range
configuration, high-depth quantization or full scaling/filter compatibility.
Known inverse-conversion profile guards are unchanged. Features remain partial;
no general conformant/bitexact or measured production-resource certification is
assigned. Source/notice provenance remains in packages/swscale/NOTICE and the
pinned upstream swscale.c update_palette implementation.
