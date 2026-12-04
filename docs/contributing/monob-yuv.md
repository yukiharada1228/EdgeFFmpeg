# Monochrome input to YUV

Visible monob input bits now convert to yuv444p, yuv422p, yuv420p, yuva420p,
nv12 and nv21 through the API and declared rawvideo/PNG image2pipe command paths.
Bits are MSB-first: black maps to luma 0 and white to 255. Chroma is 128 and
YUVA alpha is opaque. These are the fixed reference's same-size monoblack2Y
semantics; ordinary gray8 input uses a different full-to-limited transform.
An explicit intermediate gray conversion therefore changes the operation.

```ts
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', 'monob', '-video_size', '9x9',
  '-i', '/input/mono.raw', '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p',
  '-f', 'framecrc', '/output/frames.txt'
]);
```

`convertVideoFrame` owns the returned frame allocation and disjoint planes and
copies the exact bigint clock. Positive source stride padding and unused bits
past the visible width are ignored. Geometry is unchanged, so neutral chroma
needs no filter state: pixelConversionStateBytes returns zero for these paths,
and maxStateBytes may be zero. Frame/storage validation and cancellation remain
required. This does not add monochrome output quantization, scaling or general
range/matrix configuration.

The host's reviewed canonical Native reference verifies 144 complete direct
outputs and 288 complete raw/framecrc commands on each Node/R2 path, across six
targets, four sizes, scalar/default arithmetic and all-black/all-white/mixed
patterns. Four R2 cancellation/write/generation controls publish no output or
staging residue. Three unit assertions cover endpoint luma, constant chroma and
alpha, padding/unused-bit invariance, owned clocks/planes, frame/cancellation and
storage guards. Previous monochrome-to-gray/RGB and padded RGB/YUV scopes retain
separate regressions.

Grayscale depth-one PNG input additionally matches 96 complete commands per
Node/R2 path against the separately pinned auxiliary PNG CLI reference, including
Adam7 and nonzero unused packed bits. This profile is Darwin arm64 only; other
platforms are explicitly not applicable pending reviewed auxiliary provenance.
Indexed-palette PNG and transparency-driven decode-format changes are separate
scopes, not monochrome assumptions. No PNG encoding or Native process is used
by these media runtime conversions; PNG decoding uses the existing bounded API.

The canonical and auxiliary artifacts remain distinct and unchanged. Payload
budget checks and local workerd/R2 verification do not certify total production
heap/native retention, CPU, R2 costs or full conversion/filter compatibility.
No capability is promoted to conformant or globally bitexact.
