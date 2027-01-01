# GIF decoder and gif / gif_pipe demuxers

Animated GIF input is ported from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`): `libavcodec/gifdec.c` and the GIF mode of `libavcodec/lzw.c` (decoder), `libavcodec/gif_parser.c` with the `ff_combine_frame`/`av_parser_parse2` bookkeeping (framing), `libavformat/gifdec.c` (gif demuxer) and the `gif_pipe` entry of `libavformat/img2dec.c`. Stream parameters follow `avformat_find_stream_info`, `ff_rfps_add_frame` and `ff_rfps_calculate` in `libavformat/demux.c`. Provenance: `packages/avcodec/NOTICE-GIF`, `packages/containers/NOTICE-GIF-STREAM`, `packages/avformat/NOTICE-GIF`.

| Module | Role |
|---|---|
| `packages/avcodec/src/lzw-decode.ts` | `GifLzwDecoder`: `ff_lzw_decode_init/ff_lzw_decode/ff_lzw_decode_tail` (GIF bit order) |
| `packages/avcodec/src/gif-decode.ts` | `createGifDecoder`: one `gif_decode_frame` per packet, bgra canvas copy |
| `packages/containers/src/gif-stream.ts` | `GifParser`, `readGifHeader`, `openGifPackets`, `probeGifData` |
| `packages/avformat/src/gif-probe.ts` | `probeGifStreamInfo` (ffprobe-visible fields), `gifDemuxPackets` (loop replay) |
| `packages/avformat/src/gif-stream.ts` | `createGifBackend`: CLI execution through `createMediaBackend` |

## Decoder

- Output is `bgra` (`AV_PIX_FMT_RGB32` on little-endian), one frame per packet; bytes after the first image in a packet are ignored, as the decode API consumes whole video packets.
- A packet that starts with `GIF87a`/`GIF89a` is a keyframe: the screen header is re-read, the canvas reallocated and filled with the background colour when no transparency was set before the first image and a global palette exists, otherwise with `trans_color` (default `0x00ffffff`). Later packets need a successful earlier keyframe (`cannot decode frame without keyframe`).
- Disposal methods 0–3 (values above 3 are treated as 0): background disposal stores `trans_color` if the disposing frame had a transparent index, else the background colour; restore-previous snapshots the rectangle before drawing. Transparent indices are skipped. Interlaced images use the four-pass row order with the pinned pointer arithmetic.
- Global and local palettes are persistent 256-entry tables: indices past a short palette read stale entries, exactly like Native. Image rectangles wider/taller than the screen are truncated with the pinned warnings; a left/top outside the screen, a missing palette or short blocks return `AVERROR_INVALIDDATA`; an LZW code size outside `[1,11]` returns `-1` (`Operation not permitted`); an invalid screen size returns `EINVAL`. Truncated LZW data leaves the rows already drawn and the frame is still output.
- A packet with a trailer but no image returns `AVERROR_EOF`; as in `libavcodec/decode.c` this sets `draining_done`, so decoding ends there without a reported error and later packets are dropped.
- `trans_color` (`-trans_color` input option, `[0, 0xffffffff]`, decimal or `0x` hex literals).

## Framing and demuxers

- The parser splits a frame before the extension (or image separator) that follows a finished image, once a signature has been seen. Packet duration is the last Graphic Control Extension delay, or 10 when it is 0. A signature is only detected inside one demuxer read (the C `memcmp` reads zero padding), so the demuxers' read sizes are modelled exactly: `gif` reads 1024-byte chunks from the header's data offset, `gif_pipe` 4096-byte chunks from byte 0.
- Concatenated GIFs: the next file's header is attached to the previous packet, so the decoder keeps the first screen and palette (Native quirk, verified).
- `gif` demuxer: seekable header scan (`resync` skips leading bytes), `nb_frames`, duration (delays, `default_delay` for zero delays), `avg_frame_rate` (`av_reduce(100, duration/nb_frames)`), aspect `(n+15)/64`, comment and NETSCAPE loop count. Packets are in a 1/100 clock from 0. `-min_delay` and `-max_gif_delay` are range-checked but unused by the pinned demuxer. `-ignore_loop 0` replays the file `loop count` times (forever for a count of 0), each replay from byte 0 with a fresh parser and continuing timestamps; an endless replay without `-frames:v` is refused because Native would never terminate.
- `gif_pipe` (and `image2pipe` with the gif decoder, declared or detected): 1/`framerate` clock (default 25); the GIF delay is used as the packet duration in that clock, as Native does. `pos` follows `ff_fetch_timestamp`.
- Automatic probing selects `gif` (score 100) for a leading signature with nonzero dimensions. Extension-based guessing (a `.gif` name without a leading signature) is not modelled; declare `-f gif`.

## Stream parameters

`probeGifStreamInfo` reproduces ffprobe's `width`, `height`, `sample_aspect_ratio`, `r_frame_rate`, `avg_frame_rate`, `time_base`, `start_time`, `duration_ts`, `duration`, `nb_frames` and the format `start_time`, `duration`, `bit_rate` and `comment` tag. `r_frame_rate` runs the pinned analysis loop (40 duration samples and 50 packets because interpolated timestamps stay relative, 5 s analysis limit, 5 MB probe size), the `duration_gcd` rule and the standard-rate search. On the darwin-arm64 reference `demux.o` fuses `error*error` accumulation and the `sum2/n - a*a` variance into `fmadd`/`fmsub`; the darwin-arm64 profile models both with `fusedMultiplyAdd`, linux-x64 uses unfused doubles. The CLI frame rate is `av_guess_frame_rate`.

## Command scope

- Inputs: `-f gif`, `-f gif_pipe`, `-f image2pipe` (gif codec) or an automatically probed GIF; `-c:v gif`; `-default_delay`, `-min_delay`, `-max_gif_delay`, `-ignore_loop` (gif), `-framerate` (gif_pipe), `-trans_color`. Out-of-range values exit 222 (`ERANGE`), non-boolean `ignore_loop` 234, a missing signature 187 (`AVERROR_EOF`), a zero screen size 183.
- Outputs: `-f rawvideo` and `-f image2pipe` (VSCFR at the guessed rate, frames duplicated across delays), `-f framecrc` and `-f framemd5` (VFR, encoder time base 1/guessed rate); codecs `rawvideo`, `bmp`, `qoi`; `-pix_fmt` through the implemented swscale conversions from bgra (an auto-inserted scale reduces the sample aspect ratio, passthrough keeps `n+15/64`); `-frames:v`, `-map 0:v`, `-bitexact`, `-y/-n`, `-xerror`, `-max_error_rate`, `-cpuflags 0`.
- Decode errors are reported (`Error submitting packet to decoder: …`) and counted; the error rate over 2/3 exits 69; `-xerror` stops at the first error with the error's status (183, 234 or 255 for the LZW init `-1`). Without any decoded frame the framecrc/framemd5 header uses the stream time base, or nothing is written when the size is unknown or `-xerror` stopped the decoder.
- Refused before any output opens: filters (`-vf`, `-filter_complex`), `-ss/-t/-to`, `-r`, stream copy, the default image2pipe `mjpeg` and every other encoder (`gif`, `png`, ...), unsupported pixel formats, a screen size change between keyframe packets, canvases over the frame budget, options of the other demuxer. Only the media backend CLI path accepts GIF input; the timed/actor and checkpoint pipelines do not.

## Evidence

- `tests/unit/gif-decode.test.ts` — an independent textbook LZW encoder/decoder, an independent compositing restatement of the decoder on the hand-crafted fixtures, parser/header/rate units and command refusals.
- `tests/differential/gif-decode.test.ts` — byte-exact comparison with the pinned reference for 41+ fixtures (hand-crafted transparency, disposal, interlace, palettes, malformed data; Native-encoded testsrc/palettegen/transdiff/offsetting/vfr/loop/long): decoded frames, ffprobe packets (gif and gif_pipe), ffprobe stream/format fields under several demuxer options, CLI rawvideo/framecrc/framemd5/image2pipe bmp/qoi outputs with conversions and frame limits, gif/gif_pipe/image2pipe variants, option refusals and `-xerror` statuses, and concatenated streams whose second signature straddles a read boundary.
- Not run here: Workers/workerd suites and canonical Linux references.
