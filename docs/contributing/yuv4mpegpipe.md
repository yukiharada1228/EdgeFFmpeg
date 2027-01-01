# yuv4mpegpipe muxer (YUV4MPEG2 output)

This is the output side of `libavformat/yuv4mpegenc.c` at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. It includes the minimal `wrapped_avframe` encoder representation that the muxer uses as its default codec. The demuxer is documented in [yuv4mpeg-demuxer.md](yuv4mpeg-demuxer.md); decoded YUV4MPEG2 input also carries its field order, chroma location and colour range into this header (see there).

Notices: `packages/containers/NOTICE-YUV4MPEG` and `packages/avformat/NOTICE-YUV4MPEG`. Capabilities: `muxer.yuv4mpegpipe` and `encoder.wrapped_avframe` (both `partial`).

## Code

| File | Role |
|---|---|
| `packages/containers/src/yuv4mpeg.ts` | Literal port of `yuv4_write_header` (`yuv4mpegHeader`), `yuv4_init` (`yuv4mpegInit`, with Native's messages and exits) and `yuv4_write_packet`'s wrapped-frame plane loop (`yuv4mpegFramePayload`). Also exports the `FRAME\n` magic. |
| `packages/avformat/src/video-output/yuv4mpeg-output.ts` | `prepareYuv4mpegOutput` selects the output (`-f yuv4mpegpipe`, or a `.y4m` path without `-f`) and resolves the codec, `-strict`, `-chroma_sample_location` and `-flags`. It then rewrites the output to the rawvideo muxer and encoder. `attachYuv4mpegOutput` wraps the destination. `describeVideoOutput` is the one call each backend makes where its muxer header would be written. |
| `packages/avformat/src/index.ts` | `createMediaBackend` applies the selection before any dispatch, so every linear video backend sees an ordinary rawvideo output. |
| `raw-video.ts`, `png-stream.ts`, `qoi-stream.ts`, `bmp-stream.ts`, `pbm-decode.ts` | Each calls `describeVideoOutput` with its output width, height, pixel format, muxer time base and SAR. The PNG path also passes the output `-color_range`, and the rawvideo path passes whether a decoded frame configured the graph. The call is a no-op for every other output. |
| `video-codec-options.ts` | `parseAvOptionInt` and `parseAvOptionFlags` are the AVOption INT/FLAGS parsers. `parseVideoThreadType` now delegates to the flags parser, with the same messages and exits. |
| `packages/cli/src/index.ts` | Adds `-strict` and `-chroma_sample_location` to the value options. Every other backend still refuses them. |

### Why the framing wraps the rawvideo stream

`yuv4_write_packet` writes `FRAME\n` and then either the rawvideo packet or the frame planes (`wrapped_avframe`). The planes are written row by row, `AV_CEIL_RSHIFT(width, log2_chroma_w) * step` bytes per row. For every planar format `yuv4_init` accepts, that is byte-identical to the tightly packed rawvideo packet; the unit test checks this against `encodeRawVideo` with padded linesizes.

So the backends keep their rawvideo timing logic unchanged: CFR duplicate/drop, `-r`, `-t`, `-frames:v`, seeks and the rate probe. The muxer is CFR like rawvideo, because neither declares `AVFMT_VARIABLE_FPS`. The wrapped handle opens the real destination only after a description has been accepted. It then writes the header, inserts `FRAME\n` at every `frameBytes` boundary (whatever the write split) and refuses to commit a partial frame.

## Header fields

- **F**: `av_reduce(time_base.den, time_base.num, INT_MAX)` of the backend's muxer time base. This is the clock that rawvideo mode would print in a framecrc `#tb` line.
- **I**: `p`, or `b` when the encoder flags include `ildct` or `ilme`, or when the first frame reaching the encoder carries `AV_FRAME_FLAG_INTERLACED` (`ffmpeg_enc.c` `enc_open`). The PNG decoder sets that flag for Adam7-interlaced images (`pngdec.c`), so an interlaced PNG gives `Ib`; in a mixed stream the first encoded frame decides, and when no frame reaches the encoder (input `-ss` past EOF, `-t 0`) the header stays `Ip`. `enc_open` picks `AV_FIELD_BT` because no decoder here sets top-field-first. `t` needs interlaced top-field-first frames (`setfield`), which no implemented filter produces.
- **A**: the encoder SAR (`-aspect`, or the PNG `pHYs` chunk through the decoder). `0:1` is printed as `0:0`.
- **C / XYSCSS**: per pixel format. `yuv420p` uses `-chroma_sample_location` (`left` gives `C420mpeg2`, `topleft` gives `C420paldv`, anything else gives `C420jpeg`), because decoded frames of the other inputs never carry a location.
- **XCOLORRANGE**: `pick_format` forces JPEG range on non-YUV links. Gray therefore gets `FULL` once a decoded frame has configured the graph, including with `-frames:v 0`. When no frame reaches the graph (empty input, an input `-ss` past EOF, or any positive input `-ss` on an unseekable image pipe, which discards every frame), the encoder opens from the output filter's requested range. That is the forwarded `-color_range` (PNG path) or unspecified.
- The header is written even when no frame follows (`-frames:v 0`, `-t 0`, empty input), as Native does.

## Pixel formats, codecs and options

- Accepted (with a pixel pipeline in this repository): `gray` (`Cmono`), `yuv420p`, `yuv422p` and `yuv444p`, at any dimensions including odd ones.
- The strict-only formats (`gray9/10/12/16`, `yuv4{20,22,44}p9..16`, `yuva444p`) and `yuv411p`/`yuvj*` are covered by the header and init port and its unit test. They have no frame storage here, so `-pix_fmt` already refuses them.
- Every other format (for example `rgb24`, `yuva420p`, `nv12`, `gray16be`, `pal8`, `monow`) gets Native's `ERROR: yuv4mpeg can only handle ...` with exit 183, before the destination opens. `-strict -1` does not help these formats, as in Native.
- Codecs:
  - `wrapped_avframe` (default) and `rawvideo` produce identical bytes.
  - `bmp`, `qoi`, `pbm`, `pgm`, `ppm`, `pgmyuv` and `pam` get Native's `ERROR: Codec not supported.` with exit 183.
  - `copy` and every other codec are refused as unsupported.
- `-strict`, `-chroma_sample_location` and `-flags` are parsed as AVOptions:
  - Constants plus `default/max/min/none/all`, `llrint` rounding and range errors with exit 222. An undefined constant exits 234.
  - Codec stream specifiers apply as Native applies them. Non-matching specifiers are dropped unparsed. Only a bare `-strict` reaches the muxer.
  - `-flags` uses dictionary accumulation (`-flags +ildct -flags ilme -flags -ilme` gives progressive). Flags other than `ildct`, `ilme` and `bitexact` are refused as unsupported.

## Evidence

`tests/differential/yuv4mpegpipe.test.ts` compares against the pinned darwin-arm64 reference (`.build/reference/ffmpeg`, `-cpuflags 0` against the scalar profile). Output is compared byte for byte. For refusals it checks the exit status, Native's message and that nothing was opened.

| Suite | Cases |
|---|---|
| Declared rawvideo: 11 sources (yuv420p 5x3/7x5/1x1, yuv422p, yuv444p, gray 7x5/4x2, rgb24, yuva420p, nv12, gbrp) × 43 variants (codecs, `-pix_fmt`, filters, `-s`, `-r`, `-frames:v`, `-t`, `-ss`, `-aspect`, `-flags`, chroma locations, `-strict`, `-enc_time_base`, `-fpsmax`, `-fps_mode`, `-bitexact`) | 333 accepted, 140 refused |
| Rawvideo stream rates: 0/1/3/7 frames with and without a partial tail, input `-t 0`, `-ss 1`, `-framerate` and `-r`, output variants | 208 |
| BMP (bgr24, pal8, gray), QOI (rgba, rgb24) and PBM (two sizes) streams encoded by the reference, on the `image2pipe`, `*_pipe` and probed routes, × 18 variants | 357 accepted, 21 refused, plus 42 input `-ss`/`-t 0` cases |
| Refusals (codecs, pixel formats, AVOption values) | 15 against Native, plus 5 scoped refusals |
| `.y4m` / `.Y4M` extension selection and option dictionary order, written to a real file | 7 |
| PNG (gray8, rgb24, rgba, pal8, gray16be and `pHYs` inputs) × 16 variants, plus 12 input `-ss`/`-t 0` cases | 105 accepted, 5 refused |

No pinned PNG reference links this muxer. The PNG cases therefore compare against the PNG CLI reference's rawvideo frames plus its `-v verbose` output stream line, which gives the encoder pixel format, range, field order, chroma location, dimensions, SAR and an integral stream time base. The PNG refusals apply the `yuv4_init` rule, which the other paths verify directly against Native.

`tests/unit/yuv4mpeg.test.ts`:

- Restates the header and init tables independently, by reading `yuv4mpegenc.c` itself (10080 header combinations).
- Checks the wrapped-frame serialization against a naive row copy and against `encodeRawVideo`.
- Checks the option rewrite and AVOption parsing.
- Checks the framing handle: nothing opens before a description, refusal before open, arbitrary write splits, the partial-frame refusal and an inert abort.

`tests/workers/yuv4mpegpipe.test.ts` runs nine jobs in workerd through public R2 staging, compared with Native. Refusals leave no output, staging or bucket objects.

## Known gaps (excluded from the suites, not caused by this muxer)

- PNG gray or RGB input to YUV with output `-color_range pc`: the pixel data differs from Native on every rawvideo-family output.
- An input `-ss` past a partial rawvideo tail exits 0, where Native exits 69.

## Unsupported

- `-filter_complex` graphs, the timed/actor backend, multiple inputs or outputs, and `-c:v copy`.
- MP4/H264 inputs. These fail with an explicit unsupported error before the destination opens.

Audio-only inputs (WAV, raw PCM, IMA ADPCM WAV, FLAC) are not a gap: as in Native, the input is opened and then stream selection finds nothing for yuv4mpegpipe, which has no audio codec. The run fails with `Output file does not contain any stream` and exit 234, and the destination is never opened.
- Native leaves an empty output file when `yuv4_init` refuses. Here nothing is created, by project policy.
