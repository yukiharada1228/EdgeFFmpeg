# MPEG-1/MPEG-2 video encoders and the raw mpeg1video/mpeg2video muxers

This ports the default-option paths of the pinned FFmpeg 9.0.2 `mpeg1video` and `mpeg2video` encoders, from commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, for 8-bit 4:2:0 progressive pictures:

- `libavcodec/mpeg12enc.c`: `encode_init` (resolution limits, profile/level defaults, `find_frame_rate_index`, the MPEG-1 slice layout past row 174), the sequence header with the sequence extension, sequence display extension and GOP header, the picture header and picture coding extension, slice headers, `encode_mb_skip_run`, `mpeg1_encode_motion`, `encode_dc`, `mpeg1_encode_block`, `mpeg1_encode_mb_internal` and the static tables
- `libavcodec/mpegvideo_enc.c`: encoder initialisation, `ff_convert_matrix`, `update_qscale`, the input/reorder queues (`load_input_picture`, `set_bframe_chain_length` with `b_strategy` 0, `select_input_picture`), `encode_picture`, `estimate_qp`, `encode_thread`, `encode_mb_internal`, `mpv_reconstruct_mb`, `dct_quantize_c`, `clip_coeffs`, `ff_block_permute` and the packet timestamps
- `libavcodec/motion_est.c` and `motion_est_template.c`: EPZS with the small diamond, `sad_hpel_motion_search`, P-frame and B-frame estimation, `bidir_refine` (level 1), `ff_get_best_fcode`, `ff_fix_long_mvs`
- `libavcodec/ratecontrol.c`: the one-pass rate control with the default `tex^qComp` equation
- `libavcodec/mpegvideo.c`, `mpegvideo_motion.c`, `mpegvideo_unquantize.c` and the C kernels of `me_cmp.c`, `mpegvideoencdsp.c`, `hpeldsp.c`, `pixblockdsp.c` and `videodsp_template.c`
- the raw `mpeg1video`/`mpeg2video` muxers of `libavformat/rawenc.c`, plus MPEG-1/2 video streams in the existing mpegts and matroska muxers

Notices: `packages/avcodec/NOTICE-MPEG12-ENCODER`, `packages/avformat/NOTICE-MPEG12-ENCODER`, `packages/avcodec/NOTICE-MJPEG` (the add IDCTs) and `packages/avformat/NOTICE-MPEGTS-MUXER`.

Capabilities, all `partial`: `encoder.mpeg1video`, `encoder.mpeg2video`, `muxer.mpeg1video`, `muxer.mpeg2video`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mpeg12/encoder.ts` | `Mpeg12VideoEncoder`: picture queues, slice contexts, headers, macroblock coding, quantization and reconstruction. `mpeg12FrameRateIndex` is `find_frame_rate_index`. |
| `packages/avcodec/src/mpeg12/motion.ts` | `MotionEstimator` (one per slice context), `bestFcode`, `fixLongMvs`, the `mv_penalty`/`fcode_tab` tables and `ff_sqrt`. |
| `packages/avcodec/src/mpeg12/ratecontrol.ts` | `RateControl` (`ff_rate_estimate_qscale` and its helpers). |
| `packages/avcodec/src/mpeg12/dsp.ts` | SAD/SSE, `pix_sum`/`pix_norm1`, half-pel put/avg, `get_pixels`/`diff_pixels`, `emulated_edge_mc`, `draw_edges`. |
| `packages/avcodec/src/mpeg12/tables.ts` | `mpeg12data.c` and `mpeg12framerate.c` tables. |
| `packages/avcodec/src/mjpeg-idct.ts` | Now also `simpleIdctAddNeon` and `simpleIdctAddC` for inter reconstruction. |
| `packages/avformat/src/mpeg-video-output.ts` | Encoder selection, option parsing and refusals, the rawvideo rewrite and session, pixel format and thread-count choice, and `writeMpegVideo` (raw, MPEG-TS and Matroska writers). |
| `packages/avformat/src/video-source-output.ts`, `raw-video.ts` | Claim the session and hand their yuv420p frames to `writeMpegVideo`. |
| `packages/avformat/src/mpegts-mux.ts` | Stream type 0x02 for both MPEG-1 and MPEG-2 video (`get_dvb_stream_type`). |
| `packages/cli/src/index.ts` | Adds `-bf`, `-g`, `-intra_vlc`, `-alternate_scan`, `-non_linear_quant`, `-trellis`, `-mbd`, `-maxrate`, `-minrate`, `-bufsize`, `-pass`, `-profile`, `-level`, `-sc_threshold` and `-motion_est` (most only to refuse them explicitly). |

## Routing

The encoder is selected by `-c:v mpeg1video`/`mpeg2video`, or by the muxer's default video codec: `.m1v`/`-f mpeg1video` (mpeg1video), `.m2v`/`-f mpeg2video` and `.ts`/`.m2t`/`.mts`/`-f mpegts` (mpeg2video). Matroska (`.mkv`, `-f matroska`) has no MPEG default and needs `-c:v`. The route serves a `-f lavfi` video source (or a zero-input `-filter_complex` testsrc graph) and declared rawvideo input: the output is rewritten to rawvideo, and the backend passes its frames, already converted to the encoder format, to the attached session. Other inputs with `-c:v mpeg2video` keep their own routes and refusals.

The raw muxers are `FF_OFMT_FLAG_ONLY_DEFAULT_CODECS`: `-c:v mpeg2video out.m1v` fails with `mpeg1video muxer supports only codec mpeg1video for type video` (exit 234), and the other way round.

## Encoder

### Pictures and GOPs

Input frames are copied into 16-aligned planes. When the width or height is not a multiple of 16, the right and bottom edges are replicated (`draw_edges`, `EDGE_BOTTOM`). Partial macroblocks read an `emulated_edge_mc` copy clamped to the picture.

The picture type state machine is ported literally:
- one frame of encoding delay without B-frames, `max_b_frames` with them
- `picture_in_gop_number` counted per encode call, flush calls included
- the first picture and every `picture_in_gop_number + b_frames >= gop_size` become I-frames
- `-g 0`/`1` is intra-only (gop 12 for the time code), `-g` above 600 is clamped with Native's warning
- `-bf` up to 16 (above that Native warns and clamps)

Packet timestamps follow `ff_mpv_encode_picture`: non-B packets take the previous reference's pts as dts (the first one `pts - dts_delta`), B packets dts = pts. The temporal reference is `display number - coded number of the GOP's I-frame`. The GOP time code uses the coded picture number at the nominal rate of the frame rate code. The `closed_gop` bit is set on the first GOP and in intra-only streams.

With `sc_threshold` at its default 0, a P-frame whose summed `ff_sqrt(p_score) - ff_sqrt(i_score)` is positive is coded as an I-frame.

### Quantization, DCT and reconstruction

`-q:v N` sets `global_quality = (int)(118 * N)`, and `update_qscale` gives `qscale = (lambda * 139 + 8192) >> 14`, clipped to `-qmin`/`-qmax`. The intra matrix is `ff_mpeg1_default_intra_matrix`, the inter matrix flat 16, and `ff_convert_matrix` builds `(2 << 21) / (2 * qscale * matrix)`. `dct_quantize_c` applies the intra bias 96 (0 for inter). The intra DC is divided by 64 (`intra_dc_precision` 0). Coefficients are clipped to ±255 (MPEG-1) or ±2047 (MPEG-2).

The forward DCT is `ff_fdct_neon`, and reconstruction uses `ff_simple_idct_{put,add}_neon` with the PARTTRANS coefficient permutation. Under `-cpuflags 0`, it is `ff_jpeg_fdct_islow_8` with the C simple IDCT and no permutation. The dequantizers are the MPEG-1 ones (with oddification) or the MPEG-2 ones (inter mismatch control). The MPEG-2 intra mismatch control applies only with the codec bitexact flag (`-bitexact`, `-flags +bitexact`, not `-fflags +bitexact`). B-frames are not reconstructed.

Inter blocks whose 8x8 SAD against the prediction is below `20 * qscale` are not coded when the macroblock's motion-compensated variance is below `2 * qscale²`. P macroblocks with no coded block and a zero vector are skipped (never the first of a slice or the last of a row in MPEG-2). B macroblocks are skipped when they repeat the previous direction and vectors.

### Motion estimation

EPZS runs per slice context with SAD for `me_cmp`, `me_sub_cmp` and `mb_cmp`:
- predictors: left, top, top-right and median in the current picture; the previous P-frame's vectors (`p_mv_table`, zeroed for intra macroblocks, untouched by B-frames) scaled for B-frames by `pb_time`/`pp_time`
- the `mv0_threshold` early exit
- a small diamond
- `sad_hpel_motion_search` half-pel refinement, which reads the neighbouring full-pel scores from the score map

The map and score map keep their 32-bit generation counter across searches and pictures, because stale entries steer the half-pel step.

P macroblocks choose intra when the SAD against the rounded mean plus `16 * lambda >> 7` is lower. B macroblocks choose forward, backward or bidirectional: the bidirectional vectors are refined by `bidir_refine` 1, and there is no intra candidate for MPEG-1/2 B-frames. `ff_get_best_fcode` picks `f_code`/`b_code`: MPEG-2 limits vectors to ±256 half-pels. `ff_fix_long_mvs` converts P vectors out of range to intra, and truncates B vectors.

### Rate control

Without `-q:v` (and without `-flags +qscale`, which `ff_mpv_encode_init` turns into `fixed_qscale` alone, coding every picture at `global_quality` 0, i.e. qscale `-qmin`), the one-pass rate control of `ratecontrol.c` runs at `-b:v` (default 200k). Its defaults are `bit_rate_tolerance` 4000000 (raised to five frames' bits when a frame's share exceeds it), `qcompress` 0.5, `qblur` 0.5, `i_qfactor` -0.8, `b_qfactor` 1.25/1.25 and `max_qdiff` 3.

The predictors, the short-term qscale blur and the `last_qscale_for` limits are kept as in C. The binary32 stores are reproduced with `Math.fround`:
- `RateControlEntry.qscale`, the quant factors, `q` and `br_compensation` of `ff_rate_estimate_qscale`
- `get_qminmax`'s `int * float`

`pow(tex, 0.5)` is `sqrt`, which is correctly rounded on both sides. There is no VBV buffer, so the sequence header writes the maximum bit rate code 0x3ffff and the VBV size scaled from `-b:v`.

### Slices and threads

MPEG-2 writes one slice per macroblock row. MPEG-1 writes one slice per picture with a single context, and one per slice context otherwise, with the last context taking every row from 175 on. The slice contexts split the rows as `ff_mpv_init_duplicate_contexts` does. Their first rows do not read the rows above during motion estimation, so the bitstream depends on the count:
- `-threads N` gives N contexts, clamped to 32 and to the macroblock rows
- `-threads 1` or `-thread_type frame` gives one
- `-threads auto` (the default) is modelled as the reviewed 16-CPU profile of `ff_slice_thread_init`: `min(min(16, (height + 15) / 16) + 1, 16)` threads, or 1 when that minimum is 1

Native's automatic count depends on the host CPU, so the differential tests compare the default against Native with the explicit count.

### Headers and metadata

- Aspect: the sample aspect ratio comes from the frames or from `-aspect`, which is converted to a SAR and checked like `av_image_check_sar`. It picks the aspect code by the nearest error. MPEG-1 uses the float table (binary32 arithmetic). MPEG-2 uses display ratios scaled by `height / width`.
- Frame rate: the frame rate code and the MPEG-2 extension come from `find_frame_rate_index` at normal strictness.
- Profile and level: MPEG-2 writes profile Main and level Main/High 1440/High by size.
- `intra_vlc`: selects the MPEG-2 intra AC table.
- Sequence display extension: written when the frames carry a colour space. The bars sources negotiate bt470bg through the lavfi graph.

## Outputs

- Raw `.m1v`/`.m2v` (or `-f mpeg1video`/`mpeg2video`): packets back to back.
- MPEG-TS: stream type 0x02 (also for MPEG-1), PES stream id 0xe0, pts/dts rescaled to 90 kHz and shifted by `avoid_negative_ts`.
- Matroska (requires `-bitexact` or `-fflags +bitexact`, like the other Matroska outputs): `V_MPEG1`/`V_MPEG2` without CodecPrivate, as matroskaenc writes for the extradata-less encoder, with DefaultDuration, colour range tv, the matrix of the bars sources, the DisplayWidth/Height of a non-square SAR and the `Lavc mpeg2video` encoder tag.

The raw muxers are CFR and the other two VFR for the rawvideo backend's timing. `-r` on rawvideo input works for the rates the encoder lists.

## Refusals and known differences

These fail like Native, with its message and status, before any output: negative `-bf` (234), `+mv4`, `+qpel`, `+ildct`/`+ilme` on MPEG-1, `+low_delay` on MPEG-1, invalid `-qmin`/`-qmax` (234), `+cgop` with the default scene-change threshold (176), `non_linear_quant` with `-qmax` above 28 (176), the raw muxers' codec check (234), and MPEG-1 rates outside codes 1..8 that the encoder still lists (5, 10, 12 and 15 fps: `MPEG-1/2 does not support N/1 fps`, 234). Native leaves an empty output file for these encoder-open failures, which the port does not.

The program stream muxers (`-f mpeg/vob/dvd/svcd/vcd`, `.mpg`/`.mpeg`/`.vob`/`.dvd`) are written by this route too, optionally with an mp2-encoded WAV input; see [MPEG program stream muxers](mpegps-muxer.md).

These are refused as not implemented, before any output:
- `.m2ts`
- interlaced/field coding on MPEG-2
- 4:2:2 (a yuv422p input, `-pix_fmt yuv422p`, the 422 profile through `-profile`), full-range yuvj input
- `-alternate_scan 1`, `-non_linear_quant 1`, `-trellis`, `-mbd bits/rd`
- two-pass, `-maxrate`/`-minrate`/`-bufsize`, `-sc_threshold`, `-qmax` above 31, the other mpegvideo and rate-control options
- frame rates the encoder does not list (Native would insert an fps conversion)
- the linux-x64 profile (its SSE2 fdct, quantizer and IDCT are not ported; `-cpuflags 0` selects the C path there)
- audio streams in the same output (except the WAV input of a program stream output)
- inputs other than lavfi sources and declared rawvideo

## Tests

- `tests/unit/mpeg12-video-encoder.test.ts`:
  - `mv_penalty` and `fcode_tab` restated from the motion_code VLC lengths and f_code ranges
  - `ff_sqrt` against the integer square root
  - `find_frame_rate_index` against a direct search
  - the add IDCTs against the put IDCTs and a floating-point IDCT
  - the headers read back by an independent bit parser (sequence/extension/GOP fields, time codes, picture types, temporal references, slice start codes, slice context splits)
  - B-frame reordering timestamps
  - an independent naive MPEG-1 intra decoder with a floating-point IDCT reconstructing an encoded picture above 35 dB
  - encoder refusals, and the option parser's codec/muxer selection, parsing, statuses and refusals
  - pixel-format and thread-count choice
- `tests/differential/mpeg12-video-encoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg:
  - 48 lavfi source commands (six sources, both codecs, fixed quantizer and rate control, with and without B-frames)
  - 24 moving rawvideo fixtures: mandelbrot, life, testsrc2 and cellauto rendered by Native, plus LCG noise, from 1x1 to 720x576 and 48x2832, with slice splits up to 32 contexts, gop 0/1 and several bit rates
  - 16 raw/MPEG-TS/Matroska container commands
  - 62 option commands: GOP, B-frames, bit rates, quantizer spellings, intra_vlc, bitexact flags, threads, `-cpuflags 0`, aspect ratios, frame rates, frame limits
  - 15 rawvideo conversion commands
  - 10 automatic-thread commands
  - 14 Native failure statuses, 29 refusals (including the linux-x64 profile)
  - the Node CLI launcher (4 commands)
