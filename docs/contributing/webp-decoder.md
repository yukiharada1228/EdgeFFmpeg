# WebP still-image decoder and the webp_pipe demuxer

This ports the still-image paths of the pinned FFmpeg 9.0.2 `webp` decoder (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and the `webp_pipe` demuxer:

- `libavcodec/webp.c`: `webp_decode_frame`, the VP8 lossy path with ALPH alpha, and the VP8L lossless decoder
- `libavcodec/vp8.c` through the existing VP8 decoder (`packages/avcodec/src/vp8/`, see [VP8 decoder and IVF](vp8-decoder-ivf.md))
- `libavcodec/get_bits.h` (the little-endian checked reader) and `libavcodec/vlc.c` (`ff_vlc_init_from_lengths`, `build_table`, `get_vlc2`)
- `libavcodec/webp_parser.c` and `libavcodec/parser.c` (`ff_combine_frame`)
- `libavformat/img2dec.c` (`webp_probe`, the pipe branch of `ff_img_read_header`/`ff_img_read_packet`, the image2 demuxer's `WEBP` tag) and `libavformat/webp_anim_dec.c` (`webp_anim_probe`, to refuse animated files)

Notices: `packages/avcodec/NOTICE-WEBP-DECODER`, `packages/containers/NOTICE-WEBP-PIPE`, `packages/avformat/NOTICE-WEBP-PIPE`.

Capabilities, all `partial`: `decoder.webp`, `codec.webp`, `demuxer.webp_pipe`. `decoder.webp_anim` and `demuxer.webp_anim` stay unimplemented.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/webp/decoder.ts` | `decodeWebp(packet, options)`: the chunk walk, the lossy path, ALPH and `alphaInversePrediction`; `webpProbeScore`, `webpAnimProbeScore`; the `WebpCodecContext` the decoder updates like `avctx->width/height/pix_fmt`. |
| `packages/avcodec/src/webp/lossless.ts` | `decodeWebpLossless`: VP8L with `WebpBitReader`, `buildWebpVlc`/`readWebpVlc`, `inversePredict` and the transforms; the error classes `WebpDecodeError` (status `INVALIDDATA` or `EINVAL`), `WebpUnsupportedError`, `WebpBudgetError`. |
| `packages/avcodec/src/vp8/decoder.ts` | `Vp8Decoder.decode(packet, following?)`: the one narrow addition, the bytes that follow the VP8 chunk (the decoder's overread reads them in place in Native). |
| `packages/containers/src/webp-pipe.ts` | `WebpParser` (`webp_parse` over `ff_combine_frame`), `webpPipePackets` (4096-byte reads, the parse loop, the EOF flush, pts 0, 1, 2... in 1/framerate). |
| `packages/avformat/src/webp-input.ts` | `routeWebpInput`: `-f webp_pipe`, `-f webp_anim` (refused) and undeclared inputs the probes claim (`.webp` names early, other names from the generic magic probe in `index.ts`). |
| `packages/avformat/src/image2-input.ts` | The `webp` image decoder of the image2 input pipeline, its webp_pipe mode, the prescan that refuses before any output, and the fallback parameters of failed pictures. |

## Decoder

- Chunk walk (`webp_decode_frame`): the RIFF size must fit in the packet, then chunks are read while more than 8 bytes remain; sizes are padded to even, a chunk longer than the rest ends the walk (trailing junk), and `0xffffffff` is invalid. The first `VP8 `/`VP8L` chunk decodes; later ones are skipped.
  - `VP8X`: a second one, or one after the image, is an error. Its fields are read with bytestream2 semantics and the canvas size is checked with `av_image_check_size` (EINVAL). A canvas that differs from the image only warns: the image size wins.
  - `ALPH`: size 0 is an error. Every ALPH chunk sets the alpha data (`s->alpha_data`, `alpha_data_size`); compression 0 (raw) or 1 (VP8L) also sets `has_alpha`, the compression and the filter method (none/horizontal/vertical/gradient), while other compressions are skipped for those three only. So an unsupported ALPH chunk after a supported one has its bytes decoded with the earlier chunk's compression and filter. The alpha data includes the chunk's padding byte.
  - `ICCP` and `XMP ` are kept as data (frame side data and metadata in Native, which rawvideo/framecrc/framemd5 do not show). Unknown chunks are skipped.
- VP8 lossy: a fresh `Vp8Decoder` per picture (each WebP picture is a key frame and Native's frame threads each own a VP8 context); the chunk plus the following packet bytes (then zeros) are the packet and its overread. Inter frames and invisible frames are AVERROR_INVALIDDATA. The pixel format is yuv420p, or yuva420p when an ALPH chunk preceded the image.
- Alpha: raw data copied row by row, or a headerless VP8L stream of the picture size whose green channel is the alpha plane; then the first row (horizontal), the first column (vertical) and the rest by the chosen filter, as `alpha_inverse_prediction` does (the gradient clipped).
- VP8L lossless (argb):
  - the header (signature 0x2f, 14-bit sizes, `ff_set_dimensions` with EINVAL past `av_image_check_size`, version 0)
  - transforms (each at most once) in bitstream order, applied in reverse
  - entropy-coded images with an optional colour cache (1..11 bits), meta prefix codes for the primary image, five prefix codes per group, literal pixels, LZ77 copies (length and distance prefix codes with extra bits, the 120 short distance offsets, clamped references) and cache hits
  - prefix codes: simple codes (one or two 1- or 8-bit symbols) or normal codes (code length codes in the 17, 18, 0, 1... order, the max_symbol limit, repeat codes 16/17/18), built like `huff_reader_build_canonical`: no symbol is an error, one symbol reads no bits, otherwise `ff_vlc_init_from_lengths` with an 8-bit root table and `VLC_INIT_OUTPUT_LE`. Over-subscribed codes are invalid; unused entries of incomplete codes decode as -1 (no bits at the root, 8 bits in a subtable), as `get_vlc2` returns them.
  - the checked reader clamps its index at 8 bits past the chunk and reads the bytes that follow it in the packet; a pixel that starts past the end is AVERROR_INVALIDDATA.
  - predictors: the 14 modes of `inverse_predict`, with black/top/left on the first row and column and the current row's first pixel as the top-right of the last column (`x == frame width - 1`); colour transform deltas `(int8)t * (int8)c >> 5` with the new red for red_to_blue; subtract green; colour indexing with 1/2/4/8 pixels per byte and transparent black past the palette.
- Codec context: `avctx->pix_fmt` is set when a VP8/VP8L chunk starts and the size once the header is parsed; a packet that fails afterwards leaves them, and `avformat_find_stream_info` reports them. `WebpCodecContext` carries them across packets for the CLI's fallback.

## Inputs and routing

- `webp_pipe`: `-f webp_pipe`, or an undeclared input whose first 12 bytes are `RIFF....WEBP` (score 99). `.webp` names are probed by `routeWebpInput` right after the IVF route; other names are probed from the dispatcher's accepted reader at the generic magic probe (after GIF), so no input is opened twice. An animated file (a first 10-byte VP8X chunk with the animation flag) scores 100 for `webp_anim`, which is refused, as is `-f webp_anim`.
  - 4096-byte reads through `webp_parse`: a frame ends where the next `RIFF`+size+`WEBP` header starts (including headers that straddle reads, where the parser returns a negative offset and `ff_combine_frame` keeps the overread bytes). Junk after a picture belongs to its packet (the chunk walk ends at it); junk before the first picture is a packet of its own. EOF flushes the last frame.
  - Packets are numbered 0, 1, 2... in 1/framerate with duration 1. Options: `-framerate`, `-c:v webp`, `-autorotate`/`-noautorotate`. `-frame_size`, `-loop`, `-pixel_format` and `-video_size` are refused.
- image2: `-f image2` with a `.webp` name or `-c:v webp`, and numbered patterns (`img%03d.webp`) through the existing image2 demuxer (one file per packet).
- Outputs: the image2 input pipeline (`rawvideo` as cfr, `framecrc`/`framemd5` as vfr, `-frames:v`, `-map 0:v`, `-bitexact`, stream copy to framecrc/framemd5/rawvideo/image2pipe). With WebP every picture is decoded once before the output is opened, so a refused picture anywhere refuses the command first.
- Decode errors (`Decoding error` in Native) count towards `-max_error_rate` and stop at the first one under `-xerror`. When no picture decodes, Native has already opened the output:
  - it stays empty ("Cannot determine format of input after EOF", status 69 past the error rate, else 183)
  - or, when the failed packets left a size and pixel format in the codec context, the filter graph is configured from those fallback parameters, so framecrc/framemd5 get their header and the status is the error-rate check (69, or 0 under `-max_error_rate 1`)
  - under `-xerror` it stays empty with status 183
  - stream copy takes its parameters from the first picture that decodes, or from those fallback parameters.
  - `avformat_find_stream_info` stops decoding once the codec context holds a size and pixel format, so with several failed pictures the fallback parameters are those left by the first packet that completed them, not by the last one.
  - The same fallback applies to the other image2 decoders that set the codec context before failing: PNM (`ff_pnm_decode_header` sets pix_fmt and the size, then a short raster fails), BMP (`ff_set_dimensions` then pix_fmt, then a short raster or palette fails; probed by `probeBmpHeader`) and GIF (pix_fmt set at init, the screen size and aspect ratio by a keyframe header). QOI sets pix_fmt last, so its rejections always leave the output empty.

## Refusals

Refused before any output, with the reason in the message:
- animated WebP: the VP8X animation flag, ANIM/ANMF chunks, `-f webp_anim`
- EXIF chunks: Native attaches the EXIF metadata, whose orientation the CLI's autorotation applies
- raw alpha data shorter than the picture: the rest of Native's alpha plane is uninitialised
- a predictor transform that runs on colour-index-packed pixels and uses a top-right mode (3, 5, 9, 10) in the last packed column of a row after the first: Native reads the pixel past the packed width, which its frame buffer never wrote (libwebp's encoder does not write such streams; `tests/helpers/webp-synth.ts` does)
- VP8 data that ends mid-frame (Native emits undecoded rows), key frames with segmentation but no map update, the clamping_type bit
- pictures whose size or pixel format changes inside a pipe or sequence (Native reconfigures the filter graph), filters, pixel format conversion and every other output or encoder

## Fixtures

`tests/fixtures/webp/` holds files encoded by libwebp 1.6.0 (`cwebp`, `img2webp`), because the pinned build has no WebP encoder, and chunk-level variants assembled from them. `generate.mjs` computes the PAM sources, runs every command and writes `manifest.json` (description, size and SHA-256). The corpus covers:
- lossy qualities 0-100, methods 0 and 6, one and four segments, the loop filter off, simple and strong, sharpness 7
- odd sizes, 1x1, 300x1 and 1x77
- raw, compressed and quantized alpha with the none/fast/best filters, and each filter method forced in raw and VP8L-compressed ALPH chunks
- ALPH with reserved bits, skipped compression, no VP8X flag, longer data, or placed after the image
- lossless presets 0-9, near-lossless, exact, palettes of 2/4/11/200 colours (with the predictor applied after packing), grey, a 400x300 picture with entropy images and colour caches
- canvas mismatches, ICCP/XMP/unknown chunks, trailing junk
- EXIF, missing image data, a wrong signature, truncated files
- pipes (same-size lossless and lossy pictures, junk, a mixed pair), an image2 sequence and an animated file

## Tests

- `tests/unit/webp-decoder.test.ts`:
  - the VLC tables against a bit-by-bit canonical decoder, incomplete and over-subscribed codes, the reader clamp
  - the 14 predictors against the RFC 9649 formulas, the alpha filters against the specification's forward filters, written VP8L streams (packed predictors, the colour transform) against restatements
  - the chunk walk, statuses, refusals and budgets, the fallback codec context, several ALPH chunks (the later data with the earlier compression and filter) against a restated horizontal filter
  - the webp parser against a naive splitter over random concatenations, leading junk, timestamps
  - CLI routing and refusals
- `tests/differential/webp-decoder.test.ts`, byte-exact against the pinned Native ffmpeg (run with `-filter_threads 1`):
  - every still fixture to framemd5
  - rawvideo, framecrc, declared `-f webp_pipe` with options, frame limits, maps
  - pipes with junk, leading junk, RIFF headers straddling the 4096-byte reads, stream copy and image2pipe copy
  - image2 single files and sequences
  - truncated and invalid files with `-xerror` and `-max_error_rate`; sequences of failed pictures (the first completed parameters)
  - several ALPH chunks, supported and unsupported, in both orders
  - predictors over packed pixels that read no unwritten pixel
  - the refusals
  - the Node CLI launcher
- `tests/differential/image2-failed-decode.test.ts`: the fallback parameters (or the empty output) of rejected PNM, BMP, GIF and QOI pictures through the image2 input pipeline
