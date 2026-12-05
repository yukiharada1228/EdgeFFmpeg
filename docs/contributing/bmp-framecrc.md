# BMP image2pipe framecrc output

The BMP backend accepts `-f framecrc` for rawvideo encoding, BMP re-encoding and
BMP packet copy. With no output codec option, it selects rawvideo as Native does.
The existing explicit `-f image2pipe -c:v bmp` input declaration is required.

```typescript
await ffmpeg.exec([
  '-f', 'image2pipe', '-c:v', 'bmp', '-framerate', '30000/1001',
  '-i', '/input.bmpstream', '-c:v', 'copy', '-bitexact',
  '-f', 'framecrc', '/output.framecrc'
]);
```

The output includes the reference muxer software line unless `-bitexact` is set,
then the stream time base, media type, codec id, dimensions and sample aspect
ratio, followed by packet DTS, PTS, duration, size and checksum. Pixel conversion
and BMP encoder format negotiation follow the [existing color scope](bmp.md).
Copy checksums cover the original encoded packet; encoding checksums cover the
actual encoded rawvideo or BMP bytes. Writes follow backpressure and cancellation.

## Metadata probing for copy

Packet copy does not require pixel decoding to succeed. The public codec helper
`probeBmpDimensions(packet, {maxPacketBytes, signal})` models the dimensions a
fresh Native decoder establishes before a later failure. It returns 0x0 when
initialization has not established dimensions or Native's initial image-size
check rejects them. Unsupported pixel depths or malformed pixel data can still
leave valid dimensions. The probe validates packet budgets and cancellation and
allocates no pixel buffer.

This keeps framecrc metadata available for encoded-packet copy even when full
BMP decoding would fail. The new malformed cases include zero/invalid dimensions,
invalid planes/compression, unsupported depths, an out-of-file pixel offset,
invalid bitfields and a million-pixel-wide header with a short pixel payload.
The subsequent [bounded stream-info probe](bmp-stream-info.md) extends this
model across malformed packet prefixes under the default byte/time limits.
General libavformat probing remains outside this scoped implementation.

## Verification

Each Node and local workerd/public R2 path has:

- 12,096 complete Native output comparisons: eight source families, widths 1/3
  at height 3, default 25 fps, 30000/1001 and 7/3, default/scalar, zero/two frames,
  bitexact on/off, rawvideo/BMP encoding or copy, and default/fourteen requested
  pixel formats. Three source packets have distinct colors.
- 432 single-packet malformed-header comparisons: twelve mutations, three rates,
  zero/one/two-frame limits, default/scalar and bitexact on/off.
- 384 further valid-copy comparisons after introducing the dimension-only probe.

R2 tests use at most 17-byte physical reads and seven-byte writes, check the
committed bytes and staging cleanup, and exercise cancellation, write failure,
changed input and same-content generation replacement for all three codec paths.
Unit controls reject a header budget that cannot fit before opening input/output
and prevent publication after cancellation during zero-frame output opening.

Framecrc reserves 512 payload bytes in addition to the BMP frame-buffer slots.
This is explicit owned-payload planning, not measured aggregate Worker heap/CPU
certification. The 248-case R2 matrix tests each use a 120-second test budget;
no preexisting test deadline or assertion was weakened.

Linear filters and time selection now have separate evidence in
[BMP filters](bmp-filters.md) and [BMP timing](bmp-thread-seek.md). General
malformed-input diagnostics, configurable probing limits, clock/map semantics,
remaining copy-option limitations, production resource verification and
new Linux Native provenance remain open. The capability statuses remain partial.
