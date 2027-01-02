# HuffYUV and FFVHuff

`@edge-ffmpeg/avcodec` exports `createHuffyuvEncoder`, `createHuffyuvDecoder`
and the table helpers (`huffGenLenTable`, `generateBitsTable`, `storeTable`,
`readLenTable`). `@edge-ffmpeg/containers` exports a single-stream AVI muxer
(`planAviVideo`, `muxAviVideo`, stream type `AviCodedVideoStream`), an AVI
demuxer subset (`openAviVideo`, `isAviSignature`, info type
`AviCodedVideoInfo`) for these compressed streams, separate from the shared
rawvideo/PCM AVI muxer and demuxer (`avi/avi-mux.ts`, `avi/avi-demux.ts`), and `muxEncodedVideo` (framecrc/rawvideo packet output).
The media backend routes them from the command line. Everything is adapted
from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`);
provenance is in `packages/avcodec/NOTICE-HUFFYUV` and
`packages/containers/NOTICE-AVI`.

## Scope

| Codec | Pixel formats (8-bit only) | Bitstream |
|---|---|---|
| `huffyuv` | `yuv422p`, `rgb24`, `bgra` (RGB32) | version 2: interleaved 4:2:2 (`bitstream_bpp` 16), bottom-up decorrelated RGB (24/32) |
| `ffvhuff` | `yuv420p`, `yuv422p` | version 2 interleaved (`bitstream_bpp` 12/16) |
| `ffvhuff` | `yuv444p`, `gray`, `gbrp`, `yuva420p` | version 3 planar (`bits_per_coded_sample` 0, AVI biBitCount 24) |
| `ffvhuff` | `rgb24`, `bgra` | version 2 decorrelated RGB |

High bit depth formats (9–16 bit) are refused by both encoder and decoder.
The other 8-bit version 3 layouts native accepts (`yuv410p`, `yuv411p`,
`yuv440p`, `yuva422p`, `yuva444p`, `gbrap`) have no frame layout in this
runtime and are refused. A 24-bit (`rgb24`) stream decodes to `bgr0`
(native `AV_PIX_FMT_0RGB32`) including native's padding byte: 255 along the
first coded (bottom) row, then the left/plane accumulation of it (254 for
plane prediction).

## Encoder

`encode_init` is followed literally: extradata byte 0 is the predictor with the
decorrelate bit (`0x40`), byte 1 is `bitstream_bpp` (version 2) or
`(bps-1)<<4 | chroma shifts` (version 3), byte 2 carries the interlace flag
(`0x10`/`0x20`), context (`0x40`) and for version 3 the chroma/yuv/alpha bits,
byte 3 is the version marker. The initial tables come from the
`100000000/(d*d+1)` statistics through `ff_huff_gen_len_table` (heap merge with
`stats<<14 + offset`, doubling the offset until every length is below 32),
`ff_huffyuv_generate_bits_table` and the `store_table` run-length form.
Packets are the MSB-first bitstream (prefixed by per-frame tables for
`context=1`), sized as `(table bytes + (bits+31)/8) / 4` words and byte-swapped
per 32-bit word. With `context=1` the statistics start at
`w*h/(10|40)/(d*d+1)`, are halved after each stored table and count every
coded symbol.

Prediction follows `encode_frame`: left (byte-wise differences carried across
rows), plane (vertical difference first, interlaced fields use a doubled
stride) and median (`mid_pred` of left, top and left+top-topleft; the legacy
4:2:x path codes the first four pixels of the second line left-predicted).
RGB is coded bottom-up as G, B-G, R-G (and A). Median with RGB and odd widths
for 4:2:0/4:2:2 fail in encoder init with status 234 before any output opens.
Pictures where the native encoder reads rows outside the frame (median 4:2:2
height 1, median 4:2:0 height below 4, interlaced height below 6) are refused.

## Decoder

Version 2/3 extradata is parsed like `decode_init` (version from
`bits_per_coded_sample` and extradata byte 3; interlace defaults to
`height > 288` when the flag is absent). Codes are decoded with a 12-bit
primary lookup and canonical fallback; for valid streams this yields the
same symbols as native's joint VLC tables. The `BITS_LEFT`-guarded loops and
zero fills near the end of a packet are kept. Reconstruction ports
`decode_slice` including the legacy median second line and the bottom-up
`add_hfyu_left_pred_bgr32` RGB path. Refused: version 0/1 streams (no
extradata, classic tables), unknown predictors (native leaves the picture
undefined), subsampled version 3 pictures with odd dimensions (native leaves
the last chroma row/column undefined), native's width checks, packets whose
size is not a multiple of four (native keeps stale tail bytes) and reads past
the zeroed packet padding. Corrupt-stream recovery is not certified.

## Command line

Encoding takes one declared rawvideo input:

```
-f rawvideo -pix_fmt P -s WxH [-framerate R] -i /in -c:v huffyuv|ffvhuff
  [-pred left|plane|median|N] [-context 0|1] [-non_deterministic B]
  [-flags [+|-]ilme|bitexact] [-pix_fmt P] [-frames:v N] [-threads N]
  [-bitexact | -fflags +bitexact] -f avi|framecrc|rawvideo /out   (or /out.avi)
```

`-pred` and `-context` are `AV_OPT_TYPE_INT` values evaluated as expressions
with the option constants (`left/plane/median`, `default`, `min`, `max`,
`none`, `all`), range-checked (status 222) and rounded with `llrint`.
`-non_deterministic` is `AV_OPT_TYPE_BOOL`. `-context` is ignored for
`huffyuv`, whose option table skips it, like native. `context=1` with
`non_deterministic=1` is refused: native then keeps frame threads and the
table statistics depend on scheduling. Without it native output does not
depend on thread count. As in `ff_frame_thread_encoder_init`, more than 64
frame threads fail with status 234 unless `context=1` (without
`non_deterministic`) forces a single thread or `-thread_type` excludes frame
threading.

The input format must already be one the encoder accepts (automatic
conversion is not implemented; `-pix_fmt` must equal it), the input must hold
whole frames, and rates that native rawvideo probing retimes are refused. AVI
output is written in native's seekable-file layout: a first encoding pass
plans packet sizes, so the header (counters, `dwSuggestedBufferSize` = largest
chunk, RIFF/movi sizes), the 256-entry OpenDML master index reservation, the
odml JUNK, `LIST/INFO ISFT Lavf63.1.102` (omitted with `-bitexact` or
`-fflags +bitexact`), the 1016-byte JUNK, `00dc` chunks and the keyframe
`idx1` are final before output opens. Rates above 1000 fps (rewritten to
600/1 natively) and outputs beyond 1 GiB (OpenDML AVIX) are refused. framecrc
output includes the `#extradata` line.

Decoding takes one AVI input (declared `-f avi` or detected by its RIFF/AVI
signature) with a single HFYU/FFVH video stream and writes `-f rawvideo` or
`-f framecrc` (`-frames:v`, `-c:v rawvideo`, an identical `-pix_fmt`,
`-bitexact`). The output time base is the reduced strh scale/rate. The media
backend reads the header of every AVI input with the shared AVI reader
(`openAviFile`); only inputs whose video stream carries the HFYU/FFVH
compression tag take this route, every other AVI input stays on the
rawvideo/PCM AVI route.

## Evidence

`tests/differential/huffyuv-codec.test.ts` (80 tests) compares encoder packets
and extradata with Native for every scoped format, predictor and context over
four content patterns and odd/tiny sizes, and decoder output with Native
rawvideo decoding of Native-encoded progressive, interlaced (`-flags +ilme`)
and context streams. `tests/differential/huffyuv-cli.test.ts` (38 tests)
compares complete AVI (bitexact and with ISFT), framecrc and rawvideo outputs,
frame rates, frame limits and option spellings, AVI decoding to rawvideo and
framecrc, Edge-encoded AVI decoded by Native, and Native option/init failure
statuses (222/234) with no output opened. `tests/unit/huffyuv.test.ts` restates
canonical codes, Huffman optimality for the offset weights and version 3 left
prediction as a naive bit string, round-trips all 100 format/predictor/context/
interlace combinations, and covers refusals, budgets, cancellation and the AVI
container. Native comparisons ran on macOS arm64 against the pinned reference.
No workerd, production Cloudflare or other codec/container certification
evidence; Workers tests were not run for this scope.
