# MPEG-4 Part 2 video encoder and the raw m4v muxer

This ports the default-option path of the pinned FFmpeg 9.0.2 `mpeg4` encoder, from commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, for 8-bit 4:2:0 progressive pictures coded as I and P VOPs (Simple Profile):

- `libavcodec/mpeg4videoenc.c`: `encode_init` (the 8192 dimension limit, the 65535 time base denominator limit, `time_increment_bits`, the global-header extradata), the VOS/VO, VOL and GOP headers, the VOP header, `ff_set_mpeg4_time`, `mpeg4_encode_mb` for I and P macroblocks, DC prediction (`mpeg4_pred_dc`), AC prediction (`decide_ac_pred`, `restore_ac_coeffs`), the unified DC and run-level tables, `ff_mpeg4_stuffing` and the video packet header
- `libavcodec/ituh263enc.c`, `h263.c` and `mpeg4video.c`: `init_mv_penalty`, `ff_h263_encode_motion`, `ff_h263_pred_motion`, `ff_h263_update_motion_val`, `ff_h263_aspect_to_info`, `ff_h263_mpeg4_reset_dc`, `ff_mpeg4_clean_buffers`, `ff_clean_intra_table_entries`
- `libavcodec/mpegvideo_enc.c`: the MPEG-4 branches of `ff_mpv_encode_init`, the low-delay picture queue, `encode_picture` (flip-flop rounding), `frame_end` (reference edges), `encode_thread` (video packets of the slice contexts), `encode_mb_internal`, `dct_quantize_c` with the H.263 biases and `mpv_reconstruct_mb` with the H.263 dequantizers
- `libavcodec/mpegvideo_motion.c`: `mpeg_motion_internal` for `FMT_H263` (the H.263 chroma vector, edge emulation at the 16-aligned picture) with `put_pixels` or `put_no_rnd_pixels`
- the raw `m4v` muxer of `libavformat/rawenc.c`, plus MPEG-4 video in the existing avi, mp4, mov, ipod and matroska muxers

The motion estimation, the rate control and the pixel kernels are the MPEG-1/2 encoder's ([MPEG-1/2 video encoders](mpeg12-video-encoder.md)), imported and extended with small options: the H.263 `mv_penalty` and `fcode_tab`, the unrestricted-vector limits, the median predictor of `FMT_H263`, a plane origin for padded pictures, the `16 << f_code` range of `ff_fix_long_mvs`, and `put_no_rnd_pixels`.

Notices: `packages/avcodec/NOTICE-MPEG4-ENCODER`, `packages/avformat/NOTICE-MPEG4-ENCODER`.

Capabilities, all `partial`: `encoder.mpeg4`, `codec.mpeg4`, `muxer.m4v`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mpeg4/encoder.ts` | `Mpeg4VideoEncoder`: picture queue, slice contexts, headers, macroblock coding, DC/AC prediction, quantization and reconstruction; `h263MvPenalty`, `mpeg4FcodeTable`. |
| `packages/avcodec/src/mpeg4/tables.ts` | `h263data.c`, `mpeg4data.h` and `mpegvideodata.c` tables. |
| `packages/avcodec/src/mpeg12/motion.ts` | Shared EPZS search; `MotionShared` gains `origin`, `unrestricted`, `h263Pred` and `mvPenalty`, `bestFcode` a `fcode_tab` and `fixLongMvs` a range base. |
| `packages/avcodec/src/mpeg12/dsp.ts` | Shared kernels; adds `putPixelsNoRnd`. |
| `packages/avformat/src/mpeg4-video-output.ts` | Encoder selection, option parsing and refusals, and `writeMpeg4Video` (raw m4v, AVI, MOV family and Matroska writers). |
| `packages/avformat/src/mpeg-video-output.ts` | Routes MPEG-4 requests through the MPEG video session (`prepareMpegVideoOutput`, `mpegVideoPixelFormat`, `writeMpegVideo`); the m4v muxer's codec check for MPEG-1/2. |
| `packages/avformat/src/raw-video.ts` | avi outputs of the MPEG video session run VFR. |
| `packages/containers/src/avi/avi-mux.ts` | `muxAviVideoPackets` accepts coded packets (no frame size). |
| `packages/cli/src/index.ts` | Adds `-mpeg_quant`, `-data_partitioning` and `-ps` (only to refuse their non-default values). |

## Routing

The encoder is selected by `-c:v mpeg4`, or by the muxer's default video codec. The reference build has no libx264, so the default video codec of `avi`, `mp4`, `mov` and `matroska` is mpeg4, as is that of `-f m4v`. A `.m4v` name selects the `ipod` muxer (registered before `m4v` with the same extension), whose default is h264: `out.m4v` needs `-c:v mpeg4`, and only `-f m4v` writes the raw stream. The route serves a `-f lavfi` video source (or a zero-input `-filter_complex` testsrc graph) and declared rawvideo input, like the MPEG-1/2 route: the output is rewritten to rawvideo, and the backend passes its yuv420p frames to the attached session.

The raw muxers are `FF_OFMT_FLAG_ONLY_DEFAULT_CODECS`: `-c:v mpeg2video -f m4v` fails with `m4v muxer supports only codec mpeg4 for type video` (exit 234), and `-c:v mpeg4 out.m1v` with the mpeg1video muxer's message (`-c:v mpeg4` to `.h263` or `-f h263` with the h263 muxer's, see [H.263 video encoder](h263-video-encoder.md)). That check is `avformat_write_header`, which runs after the encoder opened, so encoder refusals (for example `-qmin 0`, or dimensions too large for MPEG-4) win over it with an m1v/m2v output, as in Native.

## Encoder

### Pictures

Without B-frames the encoder is low delay: every frame is coded on its own call, packets have dts = pts and the VOL says `low_delay`. The first picture and every `picture_in_gop_number >= gop_size` are I; `-g 0`/`1` is intra-only (no reconstruction at all, like `frame_reconstruction_bitfield` 0), and `-g` above 600 is clamped with Native's warning. With `sc_threshold` at its default 0, a P picture whose summed scene-change score is positive is coded as I.

Input frames are copied into pictures padded by `EDGE_WIDTH` (16), with the right and bottom edges replicated for sizes that are not multiples of 16. Reconstructed references get all four 16-sample borders drawn from the 16-aligned picture (`frame_end`), because the search allows vectors up to 16 samples outside the picture (`unrestricted_mv`).

### Headers

- VOS (profile and level 0x01, simple profile level 1), VO (`vo_ver_id` 1), VOL (simple object type, aspect ratio code or the extended 8/8-bit pixel aspect ratio, `low_delay`, `time_base.den` in 16 bits, variable VOP rate, width/height, progressive, H.263 quantizer, `resync_marker_disable` unless there are several slice contexts), then the `Lavc63.1.102` user data unless `-flags +bitexact` (or `-bitexact`).
- Without `AV_CODEC_FLAG_GLOBAL_HEADER` (raw m4v and avi) these precede every I VOP; mp4, mov, ipod and matroska set the flag, so the encoder writes them once to extradata (`-flags +global_header` does the same for m4v).
- Every I VOP starts with a GOP header whose time code is the picture's pts in seconds (`closed_gov` 0).
- VOP: type, `modulo_time_base` and `vop_time_increment` from `time = pts * time_base.num`, the rounding type of P VOPs, `qscale` and `f_code`.

The sample aspect ratio is reduced to 255/255 by `av_reduce` when a term exceeds 255 (Native's warning), and that reduced value is also what the muxers receive.

### Macroblocks

P macroblocks are inter 16x16 or intra (the EPZS decision of `ff_estimate_p_frame_motion` with the median predictor and `mb_decision` simple); an inter macroblock with no coded block and a zero vector is skipped (`not_coded`). Vectors are coded against `ff_h263_pred_motion` (left, above, above-right; only the left one on the first row of a video packet) with the H.263 MVD VLC and `f_code` residual bits; `f_code` comes from `ff_get_best_fcode` with the MPEG-4 `fcode_tab` (`16 << f_code` half-pels), and longer vectors turn the macroblock intra.

Intra blocks predict their DC from the smaller gradient of the neighbours (1024 outside the video packet), with the MPEG-4 DC scale tables, and code the difference with the DC size VLCs. `-flags +aic` enables AC prediction: `decide_ac_pred` compares the rate of the plain block with the predicted first row or column (and the alternate scans), per macroblock. Coefficients use the unified intra/inter run-level tables with the three escape modes.

The quantizer is H.263's: flat matrices, intra bias 0 and inter bias -1/4, the intra DC divided by `8 * dc_scale`, coefficients clipped to -2048..2047. Reconstruction uses the H.263 dequantizers (`2 * qscale * level ± ((qscale - 1) | 1)`, int16 stores, the same as the NEON versions), `ff_simple_idct_{put,add}_neon` (the C pair under `-cpuflags 0`) and the forward DCT `ff_fdct_neon` (`ff_jpeg_fdct_islow_8` under `-cpuflags 0`). Inter prediction toggles `no_rounding` on every P picture (flip-flop rounding, kept across a scene-change I picture), and uses the H.263 chroma vector: a half-sample position unless the luma vector is a multiple of 4.

### Slices and threads

The mpeg4 encoder is slice threaded: `-threads N` gives N slice contexts (clamped to 32 and to the macroblock rows) split like `ff_mpv_init_duplicate_contexts`. Each context after the first starts with a video packet header (resync marker, macroblock number, `quant_scale`) and resets the DC/AC predictors of the row above; each has its own `dc_val`/`ac_val` buffers and ends with MPEG-4 stuffing. `-threads auto` is modelled as the reviewed 16-CPU profile of `ff_slice_thread_init`, as for MPEG-1/2.

### Rate control

A negative `-q:v` is ignored, as `ffmpeg_mux_init.c` sets `AV_CODEC_FLAG_QSCALE` and `global_quality` only for `qscale >= 0`. Without `-q:v` (or with a negative one), the one-pass rate control runs at `-b:v` (default 200k), as for MPEG-1/2, except that the wanted bits use the current picture's pts (low delay). `-flags +qscale` is the exception: `ff_mpv_encode_init` takes `fixed_qscale` from the flag alone, so without a usable `-q:v` every picture is coded at `global_quality` 0 (qscale `-qmin`), with neither rate control nor the rate-controlled I pictures' qscale 3 lift.

## Outputs

- Raw m4v (`-f m4v`): packets back to back, the headers in band.
- AVI (`.avi`, `-f avi`): `FMP4` in `strh` and the BITMAPINFOHEADER (24 bits, no extradata), the encoder bit rate in `avih`, key frames in `idx1`, VFR timing.
- MP4, MOV and ipod (`.mp4`, `.mov`, `-c:v mpeg4 .m4v`): the `mp4v` sample entry with `esds` (object type 0x20, the extradata as DecoderSpecificInfo, the encoder bit rate and the computed average), the `Lavc63.1.102 mpeg4` (or, bitexact, `Lavc mpeg4`) compressor name in MOV and MP4 modes, `pasp` for a sample aspect ratio, in MOV mode the `tapt` atom (`clef`/`prof` with the aspect-scaled width, `enof` with the coded width) when the stream sample aspect ratio is set and not 1 (`mov_write_trak_tag`; the MP4 family never writes it), a track timescale doubled from the encoder time base up to at least 10000 and the movie timescale 1000.
- Matroska (requires `-bitexact` or `-fflags +bitexact`, like the other Matroska outputs): `V_MPEG4/ISO/ASP` with the extradata as CodecPrivate, DefaultDuration, colour range tv, the matrix of the bars sources and the `Lavc mpeg4` encoder tag.

The MOV family and AVI hold the packets (within the resident budget) because their index precedes or follows the media; raw m4v and Matroska stream.

## Refusals and known differences

These fail like Native, with its message and status, before any output: negative `-bf` (234), `+cgop` with the default scene-change threshold (176), `+low_delay` (234), invalid `-qmin`/`-qmax` (234), and the raw muxers' codec checks (234).

These are refused as not implemented, before any output:
- `-bf` above 0, `+mv4`, `+qpel`, `+ildct`/`+ilme`, `-data_partitioning 1`, `-mpeg_quant 1`, `-alternate_scan 1`, `-trellis`, `-mbd bits/rd`, two-pass, `-maxrate`/`-bufsize`, `-ps`, `-profile`/`-level`, the other mpegvideo and rate-control options, codec flags other than bitexact, aic and global_header, `-qmax` above 31
- `-flags +global_header` with AVI (the VOL in the strf extradata)
- frame rates whose terms exceed 65535 (ffmpeg reduces them for mpeg4 and inserts the frame rate conversion)
- full-range yuvj input and `-pix_fmt` other than yuv420p
- other muxers (mpegts, 3gp, ...), audio streams, muxer options and metadata
- the linux-x64 profile (its SSE2 fdct, quantizer and IDCT are not ported; `-cpuflags 0` selects the C path there)
- inputs other than lavfi sources and declared rawvideo

## Tests

- `tests/unit/mpeg4-video-encoder.test.ts`:
  - `mv_penalty` restated from the H.263 MVD VLC lengths and `fcode_tab` from the MPEG-4 f_code ranges
  - an independent MPEG-4 Simple Profile decoder (VOS/VO/VOL/GOP/VOP parsing, the macroblock layer with the escape modes, DC/AC prediction, resync markers, half-pel prediction with the rounding type, a floating-point IDCT) that reads back the headers, time codes, rounding types, video packets and `f_code` changes and reconstructs every picture above a PSNR floor, for unaligned sizes, fast motion, AC prediction, slices, rate control and global headers
  - extradata, bitexact user data and the pixel aspect ratio codes, encoder refusals
  - the option parser's codec/muxer selection (including the ipod `.m4v` rule), parsing, statuses and refusals, and the pixel-format choice
- `tests/differential/mpeg4-video-encoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg:
  - 24 lavfi source commands (six sources, fixed quantizer, rate control, AC prediction, GOP)
  - 25 moving rawvideo fixtures: mandelbrot, life, testsrc2, cellauto, scrolling crops and noise rendered by Native, plus LCG noise, from 1x1 to 720x576, with slice splits up to 32 contexts, gop 0/1, quantizer 1 and several bit rates
  - 22 raw m4v/AVI/MP4/MOV/ipod/Matroska commands
  - 13 sample-aspect commands: `-aspect` and lavfi `sar=` to `.mov` (the `tapt` atom for non-square ratios, none for 3:2 on 96x64, 1 and `sar=1/1`) and to `.mp4`, `.m4v` and `-f ipod` (no `tapt`)
  - 5 negative `-q:v` commands (ignored, default rate control) over raw m4v, AVI, MP4, MOV and Matroska
  - 44 option commands: GOP, bit rates, quantizer spellings, AC prediction, bitexact flags, threads, `-cpuflags 0`, aspect ratios (including an extended 255-reduced one), frame rates, frame limits
  - 9 rawvideo conversion commands, 10 automatic-thread commands
  - 16 Native failure statuses (including encoder refusals that win over the m1v/m2v muxer check), 28 refusals (including the linux-x64 profile)
  - the Node CLI launcher (6 commands, including `-aspect 16:9` to `.mov` and `-q:v -1` to `.avi`)
