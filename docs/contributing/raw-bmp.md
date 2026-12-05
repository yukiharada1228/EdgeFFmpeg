# Raw input to BMP encoding

Declared rawvideo input can now encode BMP through the bounded raw video
backend. It retains raw packet probing and accepted source handles, resolves
encoder pixel format before conversion, and uses BMP packets in the existing
timed transactional mux. Framecrc names `bmp` and hashes the complete encoded
packet. Empty outputs, frame limits, input/output trims, rates, encoder clocks,
aspect and bitexact output use the same clock pipeline.

The source layout remains independently owned. Encoded packet size includes
BMP row padding, masks and palettes; packet and resident bounds are checked
before opening media handles. Resident planning reserves two encoded packets
and synchronization state. Publication revalidates the accepted source after
buffered reads. Write, cancellation, source mutation/replacement and commit
failures abort the output.

BMP chooses the matching little-endian RGB depth for packed RGB/BGR inputs,
BGR24 for ordinary RGB/YUV, BGRA for alpha layouts, gray for gray16, and monob
for monow. Supported BMP-native layouts retain their format. Filter output
participates in negotiation; strict pixel format requests retain Native
refusals. Palette resizing retains error diffusion state across frames.

Packed RGB output now accepts fused byte/wide gray, monochrome, palette,
systematic palette, wide RGB and declared planar/semi-planar YUV sources.
Luma and chroma have separate bounded axes; no byte-rounded RGB intermediary
is allocated. Unscaled planar YUV uses Native table/dither selection, and the
characterized aarch64 555/565 path uses its integer NEON arithmetic. RGB444
unscaled C output has a separate dither phase, including slice-local row
origins. Mapped monochrome can read its virtual RGBA64 colors directly into
packed output with a bounded color-map workspace.

`filterThreads` in pixel conversion/resize options specifies the packed C
slice profile; its default is 16. Direct raw CLI conversion accepts
`-filter_threads` (zero selects the 16-thread reviewed profile). Explicit counts now reach raw command filter graphs through the
[filter profile plumbing](filter-threads.md). The new packed
color matrix explicitly compares profiles 1, 2, 4 and 16 where phase differs;
this is not execution-host CPU detection or certification of automatic Native
thread selection on every machine.

The existing aligned aarch64 NV12/NV21-to-byte-RGB Native path is unstable.
Default raw-to-BMP conversion through that path, including packed 555/565, remains an explicit refusal
before source acquisition; scalar mode is available. Zero-frame BMP output
can proceed because it performs no color conversion. The refusal controls
are recorded separately from byte-exact Native comparisons.

Evidence includes three source geometries, all 42 declared raw input formats,
scalar/default arithmetic, unchanged/scaled/filtered/strict/empty outputs,
clock/trim controls and both image2pipe/framecrc output. Node, actual
workerd/R2 and real launcher cases compare bytes/status/publication. This
remains finite evidence: malformed raw input recovery, arbitrary graphs,
color/primary contexts, automatic thread profiles, cross-platform terminal
acceptance and production resource certification remain incomplete.

An observed pinned NV12-to-BGR555LE run repeated forty times produced eight
different output hashes for the same input and arguments. The provenance,
input hash and counts are recorded in
[the Native observation](../../tests/fixtures/raw-bmp/nv-aarch64-observation.json).
This observation is not an allowed-output list or an acceptance oracle. The
comparison cases retain these requests as explicit refusal controls on the
characterized aarch64 profile; scalar and non-NEON RGB444 cases still compare
exact bytes.
