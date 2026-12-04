# White-zero monochrome input

The monow wire layout stores eight MSB-first pixels per byte, with zero meaning
white and one meaning black. Rows use ceil(width/8) bytes. The raw decoder copies
packet storage into an owned frame, and raw encoding preserves complete row bytes,
including unused tail bits. This identity path does not quantize an image.

Visible input converts to gray, rgb24, bgr24, rgba, bgra, argb, abgr, gbrp,
yuv444p, yuv422p, yuv420p, yuva420p, nv12 and nv21. RGB/gray endpoints and YUV
luma are 0/255, chroma is neutral 128 and alpha is opaque. The same-size bit input
model follows Native monowhite2Y; positive stride padding and bits beyond the
visible width do not become pixels. No chroma filter state is required here.

```ts
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', 'monow', '-video_size', '9x9',
  '-i', '/input/white-zero.raw', '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p',
  '-f', 'framecrc', '/output/frames.txt'
]);
```

The host reviewed canonical Native reference verifies 336 complete direct raw
outputs and 720 complete raw/framecrc commands on each Node/R2 path. Four sizes,
black/white/mixed patterns, scalar/default arithmetic, fourteen targets and
identity bytes are included. Four R2 cancellation/write/generation controls
publish no output or staging residue. Four unit assertions cover layout size,
owned raw roundtrips/exact bigint clocks, visible inversion, endpoint luma,
neutral chroma/opaque alpha, padding/tail-bit invariance and frame/storage/
cancellation preflight. Previous monob behavior has separate regression coverage.

The public converter still rejects conversion into monow or monob; raw identity
copy/encoding is separate. General output quantization, default PNG negotiation,
scaling/filter breadth, alternate ranges and PBM container support are not added
by this input layout. Payload limits and local workerd/R2 checks do not certify
total production heap/native retention, CPU or R2 costs. This capability is
partial, with no global conformant or bitexact promotion.

Subsequent work adds PBM P1/P4 APIs, stream packetization and CLI integration;
see pbm.md. Fixed-default bicubic monow/monob input resizing and PBM changing-size
byte-format output now have separate evidence in monochrome-resize.md. Packed
monochrome output quantization and general scaling/range conformance remain open.
