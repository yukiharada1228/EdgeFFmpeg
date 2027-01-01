# GIF encoder, gif muxer, GIF decoder and gif / gif_pipe demuxers

This is a port of `libavcodec/gif.c` (with `lzwenc.c` and the `put_bits_le` writer) and `libavformat/gif.c` at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, for one video stream on the linear video backends and, for `paletteuse` graphs, on the multi-input `-filter_complex` path (see [palette.md](palette.md)). GIF input (the decoder and the gif / gif_pipe demuxers) is described in [GIF input](#gif-input) below.

Notices: `packages/avcodec/NOTICE-GIF`, `packages/containers/NOTICE-GIF` and `packages/avformat/NOTICE-GIF`. Capabilities: `encoder.gif`, `muxer.gif` and `codec.gif` (all `partial`).

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/lzw-encode.ts` | `LzwEncoder`: `ff_lzw_encode_init` / `ff_lzw_encode` / `ff_lzw_encode_flush` in GIF mode. It keeps the 16411-entry hash table with `hash`, `hashNext` and `hashOffset` probing, the code width that grows once `tabsize >= (1 << bits) + 1`, the table clear at 4095 codes (the clear code is written at the current width), the trailing zero bit and the least-significant-bit-first byte packing. |
| `packages/avcodec/src/gif.ts` | `GifEncoder`: `gif_encode_init` and `gif_encode_frame` / `gif_image_write_image` over tightly packed frames (pal8 frames carry their 1024-byte palette after the indices). It also has `gifSystematicPalette` (`avpriv_set_systematic_pal2`). |
| `packages/containers/src/gif.ts` | `GifMuxer`: `gif_write_packet`, `gif_get_delay`, `gif_parse_packet` and `gif_write_trailer`. One packet is held back so its delay can come from the next one. |
| `packages/avformat/src/gif-output.ts` | `prepareGifOutput` selects the output (`-f gif`, or a `.gif` path without `-f`), parses the encoder and muxer options and rewrites the output to the rawvideo muxer. `attachGifOutput` / `claimGifOutput` make up the lazy session; a backend that does not claim it is refused when it opens the output. `gifEncoderPixelFormat` is the encoder format choice. `GifOutputWriter` chains the encoder, `mux_fixup_ts` and the muxer. `refuseUnportedGif` refuses GIF input and the palette filters. |
| `packages/avformat/src/index.ts` | Applies `refuseUnportedGif` and `prepareGifOutput` before any dispatch. |
| `video-source-output.ts`, `raw-video.ts`, `pnm-decode.ts`, `bmp-stream.ts` | The four backends that claim GIF output: video sources (`-f lavfi`, and `testsrc` in a zero-input `-filter_complex`), declared rawvideo, the PPM/PGM/PAM pipes, and the BMP pipes. Each one chooses the encoder format, selects VFR timing and passes tight frames with the encoder clock to the writer. |

## Encoder

- **Pixel formats** are `CODEC_PIXFMTS`: `rgb8`, `bgr8`, `rgb4_byte`, `bgr4_byte`, `gray` and `pal8`. Without `-pix_fmt`, a format the encoder takes passes through. Any other format gets `pick_format`'s `av_find_best_pix_fmt_of_2` choice over that list (`chooseVideoPixelFormat`). This was probed against the reference for every input format:
  - `rgb24`, `yuv420p`, `rgba`, `nv12`, `rgb565le` and the other colour formats go to `bgr8`;
  - `gray16be` and `ya8` go to `gray`;
  - `monow` and `monob` go to `bgr4_byte`.
- The conversion uses the existing swscale paths ([low-color output](low-color-output.md)), with one error-diffusion state for the whole stream, because Native's output scaler keeps its error rows from frame to frame.
- An explicit `-pix_fmt` must be one of the six formats. Native's `choose_pixel_fmt` swaps any other request for `avcodec_find_best_pix_fmt_of_list`'s pick, which is not ported (for example `-pix_fmt rgb24` becomes `rgb8`, not the `bgr8` of the default path), so such a request is refused.
- **Systematic palettes** keep `avpriv_set_systematic_pal2`'s unsigned 32-bit wrap. In `rgb4_byte`/`bgr4_byte`, indices 16..255 overflow red or blue into the alpha byte, and `get_palette_transparency_index` can pick them for the header background index.
- **Header** (first packet, or every packet with `-gifimage 1`):
  - `GIF89a`, then the width and height;
  - the flags byte (`0xf7` with a global table, `0x70` without);
  - the background index (the palette's smallest alpha below 128, else `0x1f`);
  - the aspect byte `sar.num * 64 / sar.den - 15`, or 0 when that is outside 0..255 or there is no SAR;
  - the global table when `-global_palette 1`.
  The SAR is the encoder's SAR after `av_image_check_sar`, from the source, `-aspect` or the filters.
- **Transparency and offsetting** (`-gifflags`, default `offsetting+transdiff`):
  - A pal8 frame that contains the first palette's transparent index is cropped to its non-transparent box and written with disposal "background".
  - The crop keeps `gif_crop_translucent`'s exclusive row bound in the column scans, which can drop the last row's pixels from the column box.
  - Other frames are cropped against the previous frame's indices (`gif_crop_opaque`, only when the frame carries no new palette) and written with disposal "in place".
  - `transdiff` replaces unchanged pixels with the first palette entry that the current crop does not use.
  - With `-global_palette 0`, the comparison sets the previous frame's original indices against the remapped ones, exactly as Native does.
- **Palettes**:
  - A pal8 frame whose palette differs from the first frame's gets a local table shrunk by `shrink_palette` (first occurrences in index order).
  - `-global_palette 0` gives every frame a local table.
  - A palette that returns to the first one is treated as unchanged, so it is cropped against the previous frame even when that frame used another palette.
- **Packet size**: `ff_alloc_packet` reserves `width * height * 7 / 5 + 16384` bytes. The sub-block loop stops where that estimate runs out, as Native does. The GCE delay placeholder is 5. Key frames are the first frame, or every frame with `-gifimage`.
- `-gifimage 1` keeps no state from frame to frame: every packet is a complete GIF. The muxer finds no extension introducer at the start of the later packets, so it writes them unchanged, and the file is those images back to back with a single trailer.

## Muxer

- `gif_init` sets the stream time base to 1/100. The encoder time base is the buffersink rate (1/`-framerate`, the source rate, `-r` or `-enc_time_base`).
- The gif muxer is `AVFMT_VARIABLE_FPS`, so the backends use `VSYNC_VFR`, the framecrc timing.
- `mux_fixup_ts` is ported:
  - `av_packet_rescale_ts` with rounding to nearest, where durations are rescaled only when positive.
  - The non-monotonic DTS repair to `last + 1`, for example above 100 fps.
  - Under `-xerror` the repair becomes EINVAL (exit 234), and nothing is published. Native leaves the part it had written.
- `write_packet_common`'s `guess_pkt_duration` (mux.c) runs after that: a negative duration becomes 0, and a zero duration becomes `av_rescale_q(1, 1/avg_frame_rate, 1/100)`, where `avg_frame_rate` is the encoder framerate (the output filter's frame rate, or `-r`). Without a known rate it becomes 1, because 1/100 is coarser than 1 ms. A coarse `-enc_time_base` (for example 1/7 at 25 fps) rounds every frame duration to 0 before the muxer, so the last frame's delay is one frame period (4 cs at 25 fps), not the previous pts difference.
- `loop` (default 0, range -1..65535) adds the `NETSCAPE2.0` application extension unless it is -1. It is written after the logical screen descriptor and global table of the first packet.
- The GCE delay of each packet is `av_clip_uint16` of the next packet's pts minus its own, with the int64 difference first narrowed to int. For the last packet the delay is `final_delay` when it is at least 0, else that packet's duration (also narrowed), else the previous delay.
- `gif_write_trailer` appends `0x3b`. With no packet at all (`-frames:v 0`, `-t 0`, an input `-ss` past the end, or no decodable BMP frame), Native fails with "Error writing trailer: Invalid argument" (exit 234) and leaves an empty file. Here the run exits 234 and no file is created.

## Failures that leave an empty file in Native

Native opens the output file before `avformat_write_header`. Some failures after that point leave a 0-byte file. Here the destination opens on the first byte, so the exit status is the same but no file is created:

- Muxer options rejected by `avformat_write_header`: `-loop` or `-final_delay` out of range (exit 222), empty, or an undefined constant (exit 234).
- The `FF_OFMT_FLAG_ONLY_DEFAULT_CODECS` rejection of codecs other than gif ("gif muxer supports only codec gif for type video", exit 234).
- No packet reaching the muxer (the trailer error above).
- The `-xerror` DTS repair failure above. In this case Native keeps the bytes it had already written, not an empty file.

Encoder option errors (`-gifimage 2`, `-gifflags bogus`) fail before Native opens the output, so neither side creates a file.

## Options

- **Encoder** (`-gifflags`, `-gifimage`, `-global_palette`, with or without a video stream specifier):
  - cmdutils dictionary semantics: an exact key is replaced by moving the last entry into its slot, and a `-gifflags` value starting with `+` or `-` is appended to the earlier text. Entries whose specifier does not match the video stream are dropped unparsed.
  - Flags go through the AVOption flags parser, with `offsetting`, `transdiff`, `default`, `max`, `min`, `none` and `all`; an undefined constant exits 234.
  - Booleans follow `set_string_bool`: `auto` and values outside 0..1 exit 234.
- **Muxer** (`-loop`, `-final_delay`): the last value wins, and values are parsed as AVOption ints with round-half-even. Out of range exits 222; an undefined constant exits 234. A stream specifier makes Native fail with "Unrecognized option", so it is refused here.
- **Codecs**: `gif` (the default). `rawvideo`, `wrapped_avframe`, `copy`, `bmp`, `qoi`, `pbm`, `pgm`, `ppm`, `pgmyuv` and `pam` get Native's "gif muxer supports only codec gif for type video" with exit 234. Other codec names are refused as unsupported.
- The backends' existing options still apply: `-vf`, `-s`, `-r`, `-fps_mode`, `-fpsmax`, `-enc_time_base`, `-frames:v`, `-t`/`-to`/`-ss`, `-aspect`, input `-framerate` and `-cpuflags 0`.

## Low-color fixes that the GIF default conversion relies on

These are pre-existing bugs in the rawvideo paths. Each one was reproduced on the base commit `6cc801f`, and all are now fixed:

- `yuv2rgb.c`'s ordered-dither loops restart the dither column at each tail block. After the 8-pixel blocks, the `dst_w & 4` block uses columns 0..3 and the `dst_w & 2` block uses columns 0..1. At widths with `dst_w % 8 == 6` this differs from `x & 7`. Affected: yuv420p, yuv422p and yuva420p to bgr8, rgb8, bgr4_byte, rgb4_byte and pal8.
- swscale writes pal8 as bgr8 indices plus the BGR8 palette, so bgr8 to pal8 is an index copy. Before the fix it was converted through RGB.
- The video-source, PNM and BMP paths now keep one error-diffusion state per stream, not one per frame. Frame 2 onwards of any low-color output differed before.
- PNM input to low-color rawvideo failed with "Unsupported PNM pixel format" after the output had opened.

## Evidence

`tests/differential/gif.test.ts` compares against the pinned darwin-arm64 reference (`.build/reference/ffmpeg`). Native runs with the default arithmetic and the candidate with `referencePixelArithmetic()`; the subsets marked scalar use `-cpuflags 0` on both sides. Output is compared byte for byte.

| Suite | Cases |
|---|---|
| testsrc (9 sizes and rates, from 1x1 to 320x240, 1/3 fps to 300 fps) × 18 variants (encoder/muxer options, all six `-pix_fmt`, `-t`, `-frames:v`) through `-f lavfi`; 27 through `-filter_complex`; color, rgbtestsrc and nullsrc × 4; 12 scalar | 217 |
| Declared rawvideo: 21 input formats × 25 variants (options, `-pix_fmt`, `-vf`, `-s`, `-r`, `-fps_mode`, `-enc_time_base`, `-frames:v`, `-t`, `-ss`, `-aspect`), plus 2 scalar variants each | 541 accepted, 26 scoped (rgb565le to low-color) |
| pal8 transparency, palette changes and duplicates, semi-transparent and fully transparent frames, full palettes, and LZW-heavy noise up to 400x300 × 11 variants | 110 |
| PPM (3 sizes), PGM and PAM (rgba, gray) on the `*_pipe`, `image2pipe -c:v` and probed routes (Native does not probe PAM on stdin) | 102 |
| BMP (bgr24, bgra, pal8, gray, monob, rgb8) on the `bmp_pipe`, `image2pipe -c:v bmp` and probed routes | 108 accepted, 1 scoped (rgb555le) |
| Native failures: codecs, option values, empty streams, `-xerror` with a DTS repair | 17 |
| Zero muxer durations (`guess_pkt_duration`): rawvideo at 25 fps with `-enc_time_base` 1/7, 1/3, 1/1, 2/9, with `-r`, `-fps_mode cfr`/`passthrough`, `-frames:v 1` and `-final_delay`; BMP pipe with `-enc_time_base` | 12 |
| Empty files on a real filesystem: Native leaves a 0-byte file for 9 muxer-option, codec and empty-stream failures and none for 2 encoder-option failures; here the exit status matches and no file is created | 11 |
| Low-color rawvideo fixes: tail dither widths, bgr8 to pal8, per-stream diffusion on testsrc, PPM and BMP | 122 |
| Scoped refusals (never opened), the timed backend, `.gif`/`.GIF`/`-f gif` on a real filesystem, and the Node launcher | 17 + 3 + 3 + 3 |

`tests/unit/gif.test.ts`:

- Restates the LZW coder independently (a string-keyed dictionary) and compares it on row splits, table clears and every code width.
- Restates the systematic palettes with explicit bit fields.
- Decodes encoder output with an independent GIF89a decoder, for all six formats × flags × palette modes.
- Checks the crop and GCE bytes, the muxer bytes (loop, delays, clipping, final_delay, the trailer and `gif_parse_packet`), option parsing, the format choice table, the DTS repair, the `guess_pkt_duration` fill (restated as round(100 / fps), or 1 without a rate), the budget and cancellation refusals, and the lazy destination.

## Unsupported (refused before any output opens)

- GIF input that the GIF input route does not take: an undeclared `.gif` input or input `-c:v gif` without the GIF signature (extension-only detection), and GIF-to-GIF transcoding (see [GIF input](#gif-input)). `palettegen` runs only on the timed backend (a chain-only operator); GIF output from a single-input `-filter_complex` graph.
- `-pix_fmt` outside the encoder formats, `-pix_fmt +...`, and muxer options with stream specifiers.
- `-flags`, `-strict`, `-metadata`, `-threads` and the other options this output does not parse.
- Audio options, more than one input or output, and `-filter_complex` over input files.
- Sources other than testsrc in a zero-input `-filter_complex`: Native negotiates them directly against the gif formats (`gray` for color).
- The timed/actor backend, `-c:v gif` into any other muxer, and conversions with no swscale path here (rgb555le/rgb565le to the low-color formats, 16-bit PNM to bgr8/gray).
- The Workers suite was not run for this item, because workerd's install script is not allowed by npm 11 here.

## GIF input

Animated GIF input is ported from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`): `libavcodec/gifdec.c` and the GIF mode of `libavcodec/lzw.c` (decoder), `libavcodec/gif_parser.c` with the `ff_combine_frame`/`av_parser_parse2` bookkeeping (framing), `libavformat/gifdec.c` (gif demuxer) and the `gif_pipe` entry of `libavformat/img2dec.c`. Stream parameters follow `avformat_find_stream_info`, `ff_rfps_add_frame` and `ff_rfps_calculate` in `libavformat/demux.c`. Provenance: `packages/avcodec/NOTICE-GIF`, `packages/containers/NOTICE-GIF-STREAM`, `packages/avformat/NOTICE-GIF`.

| Module | Role |
|---|---|
| `packages/avcodec/src/lzw-decode.ts` | `GifLzwDecoder`: `ff_lzw_decode_init/ff_lzw_decode/ff_lzw_decode_tail` (GIF bit order) |
| `packages/avcodec/src/gif-decode.ts` | `createGifDecoder`: one `gif_decode_frame` per packet, bgra canvas copy |
| `packages/containers/src/gif-stream.ts` | `GifParser`, `readGifHeader`, `openGifPackets`, `probeGifData` |
| `packages/avformat/src/gif-probe.ts` | `probeGifStreamInfo` (ffprobe-visible fields), `gifDemuxPackets` (loop replay) |
| `packages/avformat/src/gif-stream.ts` | `createGifBackend`: CLI execution through `createMediaBackend` |

### Decoder

- Output is `bgra` (`AV_PIX_FMT_RGB32` on little-endian), one frame per packet; bytes after the first image in a packet are ignored, as the decode API consumes whole video packets.
- A packet that starts with `GIF87a`/`GIF89a` is a keyframe: the screen header is re-read, the canvas reallocated and filled with the background colour when no transparency was set before the first image and a global palette exists, otherwise with `trans_color` (default `0x00ffffff`). Later packets need a successful earlier keyframe (`cannot decode frame without keyframe`).
- Disposal methods 0–3 (values above 3 are treated as 0): background disposal stores `trans_color` if the disposing frame had a transparent index, else the background colour; restore-previous snapshots the rectangle before drawing. Transparent indices are skipped. Interlaced images use the four-pass row order with the pinned pointer arithmetic.
- Global and local palettes are persistent 256-entry tables: indices past a short palette read stale entries, exactly like Native. Image rectangles wider/taller than the screen are truncated with the pinned warnings; a left/top outside the screen, a missing palette or short blocks return `AVERROR_INVALIDDATA`; an LZW code size outside `[1,11]` returns `-1` (`Operation not permitted`); an invalid screen size returns `EINVAL`. Truncated LZW data leaves the rows already drawn and the frame is still output.
- A packet with a trailer but no image returns `AVERROR_EOF`; as in `libavcodec/decode.c` this sets `draining_done`, so decoding ends there without a reported error and later packets are dropped.
- `trans_color` (`-trans_color` input option, `[0, 0xffffffff]`, decimal or `0x` hex literals).

### Framing and demuxers

- The parser splits a frame before the extension (or image separator) that follows a finished image, once a signature has been seen. Packet duration is the last Graphic Control Extension delay, or 10 when it is 0. A signature is only detected inside one demuxer read (the C `memcmp` reads zero padding), so the demuxers' read sizes are modelled exactly: `gif` reads 1024-byte chunks from the header's data offset, `gif_pipe` 4096-byte chunks from byte 0.
- Concatenated GIFs: the next file's header is attached to the previous packet, so the decoder keeps the first screen and palette (Native quirk, verified).
- `gif` demuxer: seekable header scan (`resync` skips leading bytes), `nb_frames`, duration (delays, `default_delay` for zero delays), `avg_frame_rate` (`av_reduce(100, duration/nb_frames)`), aspect `(n+15)/64`, comment and NETSCAPE loop count. Packets are in a 1/100 clock from 0. `-min_delay` and `-max_gif_delay` are range-checked but unused by the pinned demuxer. `-ignore_loop 0` replays the file `loop count` times (forever for a count of 0), each replay from byte 0 with a fresh parser and continuing timestamps; an endless replay without `-frames:v` is refused because Native would never terminate.
- `gif_pipe` (and `image2pipe` with the gif decoder, declared or detected): 1/`framerate` clock (default 25); the GIF delay is used as the packet duration in that clock, as Native does. `pos` follows `ff_fetch_timestamp`.
- Automatic probing selects `gif` (score 100) for a leading signature with nonzero dimensions. Extension-based guessing (a `.gif` name without a leading signature) is not modelled; declare `-f gif`.

### Stream parameters

`probeGifStreamInfo` reproduces ffprobe's `width`, `height`, `sample_aspect_ratio`, `r_frame_rate`, `avg_frame_rate`, `time_base`, `start_time`, `duration_ts`, `duration`, `nb_frames` and the format `start_time`, `duration`, `bit_rate` and `comment` tag. `r_frame_rate` runs the pinned analysis loop (40 duration samples and 50 packets because interpolated timestamps stay relative, 5 s analysis limit, 5 MB probe size), the `duration_gcd` rule and the standard-rate search. On the darwin-arm64 reference `demux.o` fuses `error*error` accumulation and the `sum2/n - a*a` variance into `fmadd`/`fmsub`; the darwin-arm64 profile models both with `fusedMultiplyAdd`, linux-x64 uses unfused doubles. The CLI frame rate is `av_guess_frame_rate`.

### Command scope

- Inputs: `-f gif`, `-f gif_pipe`, `-f image2pipe` (gif codec) or an automatically probed GIF; `-c:v gif`; `-default_delay`, `-min_delay`, `-max_gif_delay`, `-ignore_loop` (gif), `-framerate` (gif_pipe), `-trans_color`. Out-of-range values exit 222 (`ERANGE`), non-boolean `ignore_loop` 234, a missing signature 187 (`AVERROR_EOF`), a zero screen size 183.
- Outputs: `-f rawvideo` and `-f image2pipe` (VSCFR at the guessed rate, frames duplicated across delays), `-f framecrc` and `-f framemd5` (VFR, encoder time base 1/guessed rate); codecs `rawvideo`, `bmp`, `qoi`; `-pix_fmt` through the implemented swscale conversions from bgra (an auto-inserted scale reduces the sample aspect ratio, passthrough keeps `n+15/64`); `-frames:v`, `-map 0:v`, `-bitexact`, `-y/-n`, `-xerror`, `-max_error_rate`, `-cpuflags 0`.
- Decode errors are reported (`Error submitting packet to decoder: …`) and counted; the error rate over 2/3 exits 69; `-xerror` stops at the first error with the error's status (183, 234 or 255 for the LZW init `-1`). Without any decoded frame the framecrc/framemd5 header uses the stream time base, or nothing is written when the size is unknown or `-xerror` stopped the decoder.
- Refused before any output opens: filters (`-vf`, `-filter_complex`), `-ss/-t/-to`, `-r`, stream copy, the default image2pipe `mjpeg` and every other encoder (`gif`, `png`, ...), unsupported pixel formats, a screen size change between keyframe packets, canvases over the frame budget, options of the other demuxer. Only the media backend CLI path accepts GIF input; the timed/actor and checkpoint pipelines do not.

### Evidence

- `tests/unit/gif-decode.test.ts` — an independent textbook LZW encoder/decoder, an independent compositing restatement of the decoder on the hand-crafted fixtures, parser/header/rate units and command refusals.
- `tests/differential/gif-decode.test.ts` — byte-exact comparison with the pinned reference for 41+ fixtures (hand-crafted transparency, disposal, interlace, palettes, malformed data; Native-encoded testsrc/palettegen/transdiff/offsetting/vfr/loop/long): decoded frames, ffprobe packets (gif and gif_pipe), ffprobe stream/format fields under several demuxer options, CLI rawvideo/framecrc/framemd5/image2pipe bmp/qoi outputs with conversions and frame limits, gif/gif_pipe/image2pipe variants, option refusals and `-xerror` statuses, and concatenated streams whose second signature straddles a read boundary.
- Not run here: Workers/workerd suites and canonical Linux references.

With the GIF encoder now ported as well, GIF input is still refused for `-c:v gif` / `.gif` outputs: the GIF input route only drives rawvideo, bmp and qoi, and an undeclared GIF-signature input whose output another adapter (image2, gif, yuv4mpegpipe, AVI) would rewrite is refused before output opens.
