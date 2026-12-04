# BMP packet-copy stream information

BMP image2pipe/framecrc copy inspects decoder header metadata separately from
pixel decoding. `probeBmpHeader` reports whether a packet updates dimensions
and whether Native has established a pixel format. A failure before dimension
initialization preserves the previous packet's dimensions; failed dimension
initialization resets them. Later pixel failures do not erase established data.
The existing `probeBmpDimensions` API still returns only width and height.

If the first packet leaves codec parameters incomplete, the copy path scans a
bounded prefix through the same generation-pinned read handle. It stops when
parameters are complete, at EOF, or at Native's default 5,000,000-byte / five
second analysis bounds. Bytes count whole packets, including a crossing packet;
time is rounded to microseconds and checked against the preceding packet count.
The output iterator remains at its first packet. Scanning uses an independent
range iterator without caching the prefix or allocating decoded pixel storage.
The scanner closes on success, cancellation and failure. The physical number of
reads need not equal Native's buffered I/O; the contract concerns output metadata
and the existing VFS integrity/publication guarantees.

Verification on each of Node and local workerd/public R2 includes:

- 15,552 complete Native output comparisons: twelve malformed first headers,
  twelve second headers, three packet orders, three rates, zero/one/three output
  frames, bitexact on/off and default/scalar processing.
- 612 further comparisons covering seventeen palette/bitfield headers, including
  recognized RGB16/RGB32 masks, unknown masks, missing palettes and RLE headers.
- 54 boundary cases around default byte/time limits, fractional rates and
  microsecond rounding. Large input fixtures are uploaded outside the processing
  Worker; processing reads at most 65,536 bytes per request.
- Unit controls for preserved/reset/established metadata, avoiding unnecessary
  later reads, and cancellation before output provisioning. R2 controls replace
  the source with changed or identical bytes during the metadata scan and require
  failure before opening a writer, without output or staging objects.

This is scoped metadata compatibility for framed finite BMP packet copy. General
`-probesize`/`-analyzeduration` options, malformed decoder recovery, all Native
diagnostics, arbitrary image2 formats, production heap/CPU limits and Linux
Native provenance remain open. Capability statuses remain partial.
