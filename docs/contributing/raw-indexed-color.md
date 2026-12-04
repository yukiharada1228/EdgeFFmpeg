# Indexed and packed RGB rawvideo input

The public media backend converts finite rawvideo input in `pal8`, `rgb555le`,
`rgb565le` and `rgb444le` to fourteen RGB/gray/YUV output formats. This connects
the [BMP/shared converter work](bmp.md#public-color-conversion-2026-12-04) to the
existing rawvideo execution path, including output packet clocks and framecrc.

```typescript
const ffmpeg = new FFmpeg({filesystem, backend: createMediaBackend()});
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', 'rgb565le',
  '-video_size', '17x3', '-framerate', '30000/1001', '-i', '/input.raw',
  '-pix_fmt', 'rgba', '-c:v', 'rawvideo', '-bitexact',
  '-f', 'framecrc', '/output.framecrc'
]);
```

The tested output formats are bgr24, bgra, rgb24, rgba, argb, abgr, gbrp, gray,
yuv420p, yuva420p, yuv422p, yuv444p, nv12 and nv21. The selected pixel arithmetic
profile is forwarded, and CLI `-cpuflags 0` selects the scalar path.

A pal8 raw packet contains its width-by-height index plane followed by a
1,024-byte BGRA palette. Every frame has its own palette. Packed RGB input uses
little-endian 16-bit words; reserved bits are ignored as in the pinned Native
conversion. These bytes are format input, not a BMP container.

## Verification

The new Node and local workerd/public R2 tests each compare 3,360 commands with
the verified local Native reference. Every output byte is compared, including
complete framecrc headers, timestamps, durations, packet sizes and checksums.
The matrix keeps all combinations of:

- Four source formats, fourteen requested output formats and default/scalar.
- Widths 3, 8 and 17 at height 3 and frame rate 30000/1001.
- Four frames with distinct colors, indices and per-frame palettes.
- All frames, two frames, zero frames, output `-ss 0.02 -t 0.05`, and input
  `-ss 0.02` with two output frames.
- Rawvideo and framecrc output, with `-bitexact`.

R2 tests return at most 17 bytes per physical read and write at most seven bytes
per call. They verify one input reader, one successful commit, no abort and no
remaining staging objects. Four further controls verify that cancellation,
write failure, changed input and same-content generation replacement abort
publication and remove staging.

Each R2 matrix test contains 420 live Native/R2 cases and has a 120-second test
budget. The macOS run took about 19–20 seconds per pal8 test and 7–9 seconds per
packed RGB test (about 85 seconds for the whole file). These are test wall times,
including Native process startup and R2 dispatch, not Worker CPU measurements.
No preexisting test deadline or assertion was changed.

## Scope

This evidence covers the named finite fixtures and selections. General clocks,
color metadata, filter graphs, scaling of these input formats, output palette
quantization, conversion into packed RGB16, malformed-input diagnostics and
production resource verification remain open. Local workerd results do not
establish a production Cloudflare run or new Linux Native provenance. The
relevant capabilities remain partial.
