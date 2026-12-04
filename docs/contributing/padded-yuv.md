# Unused-byte RGB input to YUV

rgb0, bgr0, 0rgb and 0bgr input now converts to yuv444p, yuv422p, yuv420p,
yuva420p, nv12 and nv21 through `convertVideoFrame` and the ordinary rawvideo
command backend. These formats carry three color components in four storage
bytes. The unused byte is ignored, regardless of its value; it is not an alpha
channel. YUVA output supplies opaque alpha.

```ts
await ffmpeg.exec([
  '-f', 'rawvideo', '-pixel_format', '0rgb', '-video_size', '16x16',
  '-i', '/input/pixels.raw', '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p',
  '-f', 'framecrc', '/output/frames.txt'
]);
```

The existing four-byte RGB descriptors and generic fixed-point RGB conversion
path already model the correct channel offsets. Native verification now permits
these YUV destinations. This uses packed RGB Q6 chroma and the existing bounded
resampling machinery, rather than the systematic-palette table quantization or
the special even-width bgr24 shortcut. The frame and separate chroma state
budgets, cancellation checks, padded-stride validation, owned output planes and
copied exact bigint clocks follow the existing converter contract.

The reviewed canonical Native reference supplies 192 complete direct outputs:
four inputs, six targets, four odd/even sizes and scalar/default profiles. Node
and R2/workerd each match 384 complete raw/framecrc commands. Sixteen R2 write,
cancellation and changed/same-content source-generation controls publish no
output and leave no staging objects. Unit checks sweep all unused byte values
across a test image, verify unchanged YUV plus opaque alpha, independent ownership
and clocks, exact state preflight, frame budgets and cancellation. Prior RGB/
palette/YUV/PNG behavior retains separate regression coverage.

This is the existing default full-RGB-to-limited-YUV BT.601 model, not a general
matrix/range implementation. Converting other formats into these unused-byte
packings, arbitrary scaling/filter behavior and total production heap/CPU/R2
measurements remain incomplete. Known inverse YUV-to-RGB profile diagnostics
remain unchanged; these forward conversions do not silently force a CPU profile.
No global conformant or bitexact capability status is assigned.
