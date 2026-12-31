# Netpbm family: pgm / ppm / pgmyuv / pam

This ports the rest of the PNM family around the existing PBM implementation, from the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`:

- `libavcodec/pnm.c` (`ff_pnm_decode_header`)
- `pnmdec.c` (`pnm_decode_frame`)
- `pnmenc.c` and `pamenc.c` (the encoders)
- `pnm_parser.c` with `parser.c` `ff_combine_frame`
- the `img2dec.c` `pgm_pipe`, `ppm_pipe`, `pgmyuv_pipe` and `pam_pipe` probes

P1/P4 and `pbm_pipe` keep their dedicated implementation (`pbm.ts`, `pbm-native-parser.ts` and the PBM backend). See the `pbm-*.md` documents for that.

Notices: `packages/avcodec/NOTICE-NETPBM`, `packages/containers/NOTICE-NETPBM` and `packages/avformat/NOTICE-NETPBM`.

Capabilities, all `partial`:

- `encoder.pgm`, `encoder.ppm`, `encoder.pgmyuv`, `encoder.pam`
- `decoder.pgm`, `decoder.ppm`, `decoder.pgmyuv`, `decoder.pam`
- `demuxer.pgm_pipe`, `demuxer.ppm_pipe`, `demuxer.pgmyuv_pipe`, `demuxer.pam_pipe`
- the matching `codec.*` rows

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/pnm.ts` | `decodePnmHeader` is a literal `ff_pnm_decode_header`. It takes an optional `PnmCodecState` (the `AVCodecContext` fields it writes). `decodePnm` is `pnm_decode_frame`. `encodePnm` covers the P5/P6, stacked-P5 (pgmyuv) and P7 packets. |
| `packages/containers/src/pnm-stream.ts` | `openPnmStream` is `pnm_parse` plus `ff_combine_frame`, over semantic 4096-byte image2pipe packets. |
| `packages/avformat/src/pnm-probe.ts` | The `*_pipe` read_probe functions. `pgmyuv` differs from `pgm` only by `av_match_ext(url, "pgmyuv")`. |
| `packages/avformat/src/pnm-backend.ts` | Option scope and refusals for the decoding backend. |
| `packages/avformat/src/pnm-decode.ts` | Runs the backend: decode, pixel-format choice, conversion, the CFR/VFR sync and the rawvideo, image2pipe, framecrc and framemd5 writers. |
| `packages/avformat/src/raw-video.ts` | Lets declared rawvideo input use the `pgm`, `ppm`, `pgmyuv` and `pam` encoders. |
| `packages/avformat/src/index.ts` | Routes the backend: `-f {pgm,ppm,pgmyuv,pam}_pipe`, `-f image2pipe -c:v {pgm,ppm,pgmyuv,pam}`, probed image2pipe input and fully undeclared input. The PNM probe runs after the PNG, QOI and PBM probes and before BMP. |

## Decoders

`ff_pnm_decode_header` is ported token by token.

### Header tokens

- `pnm_get` skips spaces and `#` comments.
- It copies at most 31 bytes. The 32nd byte is consumed and dropped.
- At the end of the data, the last byte is consumed but not stored.
- `strcmp` and `atoi` stop at an embedded NUL.
- `atoi`/`strtol` clamp to `long`, then truncate to `int`.
- The end-of-data check comes before the maxval token. So a header that ends exactly at the end of the data is accepted, and then the raster size check rejects it.

### Pixel formats

- P1/P4 decode to `monow`.
- P2/P5 decode to `gray`, or `gray16le` when maxval ≥ 256.
- Under `pgmyuv`, P2/P5 decode to stacked `yuv420p`. With maxval ≥ 256 they decode to `yuv420p9le` (below 512), `yuv420p10le` (below 1024) or `yuv420p16le`. The width must be even and 2·H must be divisible by 3.
- P3/P6 decode to `rgb24`, or `rgb48le` when maxval ≥ 256.
- P7 decodes by depth and maxval:
  - depth 1: `monob` when maxval is 1, otherwise `gray` or `gray16le`
  - depth 2: `ya8` or `ya16le`
  - depth 3: `rgb24` or `rgb48le`
  - depth 4: `rgba` or `rgba64le`

  Both `TUPLTYPE` and the legacy `TUPLETYPE` keyword are accepted. 16-bit output is native-endian (little-endian) storage, as on the reference hosts.

### Invalid maxval

A maxval of 0, or one above 65535, becomes 255 (Native logs `Invalid maxval`). Under P7 such a maxval rejects the header instead.

### Scaling, written as in pnmdec.c

- **ASCII.** Each sample is `((1<<n)-1)*v + maxval/2) / maxval` in unsigned arithmetic. `v > maxval` gives `value %d larger than maxval %d`. The digit loop runs at most six reads (`k < 6 && c <= 9`), so a sixth digit is consumed and dropped. Reads past the packet see the zero padding.
- **Binary 8-bit with maxval below 255** (gray and rgb only): `(b*f + 64) >> 7` with `f = (255*128 + maxval/2) / maxval`. The result is truncated to a byte, so bytes above maxval wrap.
- **Binary 16-bit with maxval below 65535**: `(v*f + 16384) >> 15` with `f = (65535*32768 + maxval/2) / maxval`, in wrapping unsigned 32-bit arithmetic.
- **No rescale.** `ya8`, `rgba` and `yuv420p9`/`10` are copied raw, or byte-swapped for the 16-bit storage. `yuv420p16` scales like the gray16 case.
- **P7 BLACKANDWHITE** reads one byte per pixel and keeps `b & 1`.

### Parser context side effects

`ff_pnm_decode_header` writes `pix_fmt` and `ff_set_dimensions` before some of its checks. Those values stay in the parser's `AVCodecContext` even when the header is then rejected, and Native uses them as the stream parameters when no frame decodes.

Examples:

- A pgmyuv header with an odd width leaves `yuv420p` at W×H. The parser discards the buffered bytes at EOF, so Native writes a framecrc header with those dimensions and exits 0.
- A header with zero dimensions leaves only the pixel format.

`PnmCodecState` and `PnmPacketStream.parameters` model this. With no decoded frame, the backend behaves as follows:

| Parser state | Result |
|---|---|
| No pixel format | Exit 183 (`Cannot determine format of input after EOF`), no output |
| Pixel format but no dimensions | Exit 234 |
| Pixel format and dimensions | Writes the header and exits by the decode error rate (69 above `-max_error_rate`, else 0) |

### Native quirk: P7 BLACKANDWHITE framing

`pnm_parser.c` frames a P7 BLACKANDWHITE image by `av_image_get_buffer_size(MONOBLACK)`, which is the packed one bit per pixel. The raster, however, has a byte per pixel. So Native cannot decode its own `-c:v pam -pix_fmt monob` output through `pam_pipe`: every packet fails and the run exits 69. This port reproduces that (the `p7-mono` differential fixture). Decoding one whole image as a single packet (unit test) works.

## Encoders

### Packets

- **`pgm`**: `P5\n%d %d\n%d\n` for `gray` (255) and `gray16be` (65535).
- **`ppm`**: `P6` for `rgb24` and `rgb48be`.
- **`pgmyuv`**: `P5` with height `h*3/2`.
  - The luma rows come first, then each chroma row as U then V, `n>>1` bytes each.
  - For `yuv420p` with an odd width or height, the encoder fails with `pgmyuv needs even width and height` (`AVERROR(EINVAL)`). Native exits 234. Edge also exits 234, but before any output opens, whereas Native has already written an empty file or the framecrc header.
  - `yuv420p16be` has no such check. Odd sizes are ported literally: `h>>1` chroma rows of `w` bytes.
- **`pam`**: `P7\nWIDTH %d\nHEIGHT %d\nDEPTH %d\nMAXVAL %d\nTUPLTYPE %s\nENDHDR\n`, using the tuple type, depth and maxval of `pamenc.c` for each of the 9 pixel formats. `monob` writes one 0/1 byte per pixel.

### Choosing the encoder pixel format

- **Without `-pix_fmt`**: `pick_format` runs over the encoder's `pix_fmts` list. This uses `chooseVideoPixelFormat`, the existing avfilter `av_find_best_pix_fmt_of_2` scoring.
- **With `-pix_fmt X` that the encoder lists**: X is used.
- **With an unlisted X**: `choose_pixel_fmt` picks the best entry relative to X. For example, `-c:v pgm -pix_fmt rgb24` selects `gray`.

The two loops differ only in their final tie-break: list order versus AVPixelFormat order. No pair in these lists ties on score, padded bits and component count, so they agree here.

### Conversions

Each decoded frame is converted to the chosen format by one of:

- identity
- swscale's lossless unscaled byte swap: `gray16`, `ya16`, `rgb48`, `rgba64` and `yuv420p16` between le and be
- this repository's swscale conversions, for formats that have frame storage here, for example `rgb24`→`gray`, `gray`→`rgb24`, `rgb24`→`yuv420p`, `rgb24`→`rgb48be`, `gray`→`monow` and `rgba`→`rgb24`

Any other conversion is refused before output, for example `yuv420p10le`→`yuv420p16be` (`-c:v pgmyuv` from a 10-bit pgmyuv input).

## Outputs and timing

### Formats

- `-f rawvideo`: the tight planes (`av_image_copy_to_buffer`, align 1).
- `-f image2pipe` with `-c:v rawvideo|pbm|pgm|ppm|pgmyuv|pam`. The muxer's default codec is `mjpeg`, which is refused.
- `-f framecrc`.
- `-f framemd5` (`#format`, `#version: 2`, `#hash: MD5`, the stream lines and the column line), with the `#software` line unless `-bitexact`.
- `-f yuv4mpegpipe` through the shared rawvideo framing.
  - pgmyuv input carries `AVCOL_RANGE_MPEG`, so the header gets `XCOLORRANGE=LIMITED`.
  - The pgm/ppm/pgmyuv/pam encoders get `ERROR: Codec not supported.` with exit 183.

### Timing

Packets carry the image2pipe clock: pts = packet index, time base `1/framerate` (25 by default, or input `-framerate`). Frames go through the shared `video_sync_process` model, VFR for framecrc/framemd5 and CFR otherwise. A packet that fails to decode therefore leaves a pts gap in framecrc/framemd5 and a duplicated frame in rawvideo/image2pipe, as in Native.

### Errors and options

- Each decode error is reported and counted. `-xerror` stops at the first error with exit 183. Otherwise, after the output is published, an error rate above `-max_error_rate` (float32, default 2/3) exits 69.
- An empty input exits 234 (`Output file does not contain any stream`).
- Accepted options:
  - global: `-y`, `-n`, `-hide_banner`, `-xerror`/`-noxerror`, `-max_error_rate`
  - input: `-f`, `-c:v` (it must match the `*_pipe` codec), `-framerate`, `-bitexact`/`-fflags +bitexact`
  - output: `-f`, `-c:v`, `-pix_fmt`, `-frames:v`/`-vframes`, `-bitexact`/`-fflags +bitexact`, one `-map 0[:v[:0]]`, `-an`/`-sn`/`-dn`
- Everything else is refused before output opens. That includes `-ss`/`-t`, `-vf`, `-c copy`, `-pix_fmt +fmt`, decoder overrides such as `-f pgm_pipe -c:v ppm`, and other muxers.

## Refusals and known differences

- **PFM/PHM float maps** (`P F`, `P f`, `P H`, `P h`) are refused as `unsupported-command` once their dimensions parse, by both the parser and the decoder. Native decodes them to `gbrpf32le`/`grayf32le`, even through `ppm_pipe`. Native's probe sends such files to `pfm_pipe`/`phm_pipe`, which are not implemented.
- **Lowercase magics** (`p5`) are not PNM. Native finds no header and exits 183; so does Edge.
- **P7 is never probed.** `pnm_probe` needs a digit or `#` right after the magic line, and FFmpeg-written P7 headers start with `WIDTH`. Native then fails to open the input (183), or through image2pipe maps no stream (234). Edge refuses both with a nonzero exit and no output, through its existing unknown-input paths.
- **Mid-stream changes.** A stream whose decoded dimensions or pixel format change mid-stream (for example P5 then P6 in `pgm_pipe`) is refused, and nothing is published. Native reconfigures the filter graph.
- **Read-ahead.** After `-frames:v`, Edge stops reading, while Native decodes a few frames ahead (queue credits). Decode errors in those frames could change Native's exit status. This is not modelled here, unlike the PBM tail credits.
- **Large inputs with no decodable frame.** Stream parameters for an input with no decodable frame are the parser state at EOF. Native uses its `find_stream_info` probe window (5 MB), so inputs larger than that with no decodable frame are not certified.
- **Workers suite.** The Workers suite was not run for this item, because the workerd install scripts are skipped in this environment.

## Tests

- **`tests/unit/netpbm.test.ts`**
  - An independent BigInt restatement of `pnmdec.c` for 39 single-image fixtures.
  - Header token, maxval and side-effect edges.
  - ASCII digit, overflow and truncation edges.
  - The 15 encoder formats checked against hand-built packets.
  - Parser framing: 4096-byte boundaries, ASCII continuation, resynchronisation, float refusal and budgets.
  - Backend refusals before any output opens, and cancellation.
- **`tests/differential/netpbm.test.ts`**, byte-exact output and exit status against the pinned Native ffmpeg:

  | Area | Commands |
  |---|---|
  | Decoder matrix (40 fixtures × rawvideo/framecrc/framemd5 ± bitexact) | 160 |
  | Decoder selection (image2pipe `-c:v`, probed, image2pipe-probed, `.pgmyuv` extension, CR before LF) | 78 |
  | Rawvideo input to all 14 encoder formats × 2 sizes × image2pipe/framecrc, plus 4 filtered (`-vf`) encodes | 58 |
  | Decoded to encoder, with negotiation, byte swaps and conversions | 63 |
  | Incompatible `-pix_fmt` and yuv4mpegpipe | 15 |
  | Frame limits and rates | 6 |
  | Malformed and resync cases | 26 |
  | Refusals (no output) | — |
  | P7 never probed | — |
  | Odd pgmyuv: exit 234 against Native | — |
