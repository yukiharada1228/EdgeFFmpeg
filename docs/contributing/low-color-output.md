# Default byte-stored four-bit and eight-bit color output

Swscale conversion and default bicubic resize now produce rgb4_byte/bgr4_byte
and rgb8/bgr8 from the sixteen existing gray, packed/planar RGB, YUV and packed
monochrome sources. Four-bit values occupy a byte per pixel; this does not add
the nibble-packed rgb4/bgr4 layouts. Same-format low-color identity copies owned
visible bytes. Systematic low-color input can also convert/resize to monow/monob.

The fused implementation preserves Q6 RGB or 14-bit monochrome ingestion,
Q14 horizontal filtering, Q12 vertical filtering, gray range conversion, RGB
chroma pairing and one/two/general output selection. Full internal chroma uses
Native default error diffusion; subsampled even-width output uses ordered Bayer
and the legacy unscaled planar path where applicable. Matrix arithmetic is kept
before byte quantization; byte-rounded RGB is not used as an intermediate.

Error diffusion belongs to one sequential scaler instance. createPixelDitherState
provides an opaque bounded state for conversion/resize calls. An omitted state
means an independent scaler. createPixelResizeContext retains the state across
frames and replaces it on source/output geometry, format or arithmetic changes.
Discard a context after an aborted/failed frame; checkpoint serialization and
custom sws dithering flags are not implemented. State bytes include the three
Int32 error rows (width+3 each), in addition to coefficient tables. Budget and
input storage guards remain active.

Linear, frame-graph, replay, actor and timed paths own separate contexts for
individual conversion stages/traversals. Replay payload bounds include replicated
dither state. Raw CLI output retains one context; PBM dimension changes reconstruct
filter contexts instead of reviving an earlier geometry's error rows. The Native
automatic mono hflip path through bgr4_byte is now connected without format
substitution. Existing input-generation fencing and transactional output remain.

Tests compare 868 Native API command outputs per Node and workerd/R2 runtime
(876 decoded output frames), including a three-frame stateful sequence for each
target. CLI tests compare 1,152 commands per runtime: 1,024 three-frame raw
commands, 96 PBM/raw-PBM hflip commands and 32 changing-PBM commands. Six API and
four CLI R2 fault controls prevent publication. The existing 2,601-case format
selection matrix and five-path Native output checks are retained. Receipts and
scoped source/reference hashes live under .build/low-color.

Default arithmetic on the selected host and explicit scalar arithmetic are
covered. General range/matrix metadata, custom dither flags, all source/output
layouts, low-color-input resizing into arbitrary byte targets, restartable ED
state and complete filter/codec/runtime conformance remain incomplete.

The explicit PixelDitherState now has a versioned frame-boundary state codec;
see dither-checkpoints.md. This supersedes the earlier component serialization
limitation. Private CLI/graph context export and automatic orchestration are
still incomplete. Failed or busy state cannot be checkpointed or reused.

## Corrections found by the GIF encoder item

These were found while porting the GIF encoder ([gif.md](gif.md)), reproduced on the base commit, and fixed:

- **Tail dither columns.** The unscaled yuv420p, yuv422p and yuva420p path now uses `yuv2rgb.c`'s dither column order. After the 8-pixel blocks, the `dst_w & 4` and `dst_w & 2` tails each restart at column 0, so widths with `dst_w % 8 == 6` use columns 0..1 for their last two pixels.
- **bgr8 to pal8.** This is an index copy plus the BGR8 palette, as swscale writes pal8 through bgr8.
- **One diffusion state per stream.** Video sources, PNM pipes and BMP pipes keep one dither state for the stream, like the rawvideo path.
- **PNM to low-color rawvideo.** PNM input now writes the low-color formats instead of failing after the output opened.

`tests/differential/gif.test.ts` compares 122 rawvideo outputs for these fixes against Native.
