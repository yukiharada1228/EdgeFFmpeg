# MPEG-4 Part 2 video decoder and the raw m4v demuxer

This ports the C paths of the pinned FFmpeg 9.0.2 `mpeg4` decoder (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for rectangular, progressive, half-pel, 8-bit 4:2:0 streams: Simple Profile I/P-VOPs and the Advanced Simple Profile B-VOPs, without quarter-pel or GMC.

- `libavcodec/mpeg4videodec.c`: the VOS/VO/VOL/GOP/user data/VOP headers (`ff_mpeg4_parse_picture_header`, `decode_vol_header`, `decode_vop_header`, `decode_user_data`), `mpeg4_decode_mb`, `mpeg4_decode_block`, DC prediction (`mpeg4_pred_dc`, `mpeg4_get_level_dc`), AC prediction (`ff_mpeg4_pred_ac`), `mpeg4_is_resync`, the video packet header, `ff_mpeg4_workaround_bugs`, the packed B-frame buffer of `mpeg4_decode_picture_header`/`ff_mpeg4_frame_end`
- `libavcodec/h263dec.c`, `ituh263dec.c`, `h263.c`: `ff_h263_decode_frame` (reference handling, output order, the flush), `decode_slice`, `ff_h263_resync`, `ff_h263_decode_motion`, `ff_h263_pred_motion`, `ff_h263_update_motion_val`
- `libavcodec/mpeg4video.c`: `ff_mpeg4_clean_buffers`, direct mode (`ff_mpeg4_init_direct_mv`, `ff_mpeg4_set_direct_mv`)
- `libavcodec/mpegvideo_dec.c`, `mpegvideo_motion.c`, `mpegvideo.c`, `mpegvideo_unquantize.c`: reconstruction for `FMT_H263`, `hpel_motion`, `mpeg_motion_internal` (H.263 chroma vectors, emulated edges), `chroma_4mv_motion`, the H.263 intra and the MPEG-2 style dequantisers
- `libavcodec/xvididct.c`: the Xvid IDCT that the workaround switches to for Xvid streams
- `libavcodec/mpeg4video_parser.c`: the frame split of `mpeg4_find_frame_end`
- `libavformat/m4vdec.c`: `mpeg4video_probe` and the raw demuxer

Notices: `packages/avcodec/NOTICE-MPEG4-DECODER`, `packages/avformat/NOTICE-MPEG4-DECODER`.

Capabilities, both `partial`: `decoder.mpeg4`, `demuxer.m4v` (`codec.mpeg4` now covers both directions).

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mpeg4/decoder.ts` | `Mpeg4VideoDecoder` (`decode(packet, tag)`, `flush()`, `streamInfo`, `vopTimes`) and `splitMpeg4Frames` (the parser split). |
| `packages/avcodec/src/mpeg4/vlc.ts` | The MCBPC, CBPY, MVD, DC size and B macroblock type VLCs over the encoder's tables, and the intra/inter RL tables with `max_level`/`max_run`, flattened to one 12-bit lookup. |
| `packages/avcodec/src/mpeg4/xvid-idct.ts` | `ff_xvid_idct` with the C put/add clamps. |
| `packages/avcodec/src/mpeg4/tables.ts` | The encoder's `h263data.c`/`mpeg4data.h` tables, shared. |
| `packages/avformat/src/mpeg4-video-input.ts` | `m4vProbe`, the raw, AVI, MOV/MP4 and Matroska stream readers, the frame clock and the two decoding passes. |
| `packages/avformat/src/index.ts` | Routes `-f m4v`, probed raw streams and MPEG-4 tracks of AVI/MOV/MP4/Matroska inputs decoded to rawvideo, framecrc or framemd5 (after the ProRes route). |

## Decoder

- Headers: the start code loop reads VOS (profile/level), the visual object (video range and colour description), VOL, user data and GOP headers until the VOP start code, with extradata parsed at construction like `decode_init`. The VOL keeps `vol_control_parameters`/`low_delay` (or the Simple/ASP object type default of the first picture), the time increment resolution and fixed rate (`avctx->framerate`), the pixel aspect code or extended ratio, the MPEG quantiser with its default or loaded matrices, `resync_marker_disable` and the complexity estimation bit counts the VOP header skips.
- `decode_user_data`: the DivX (`DivX%dBuild%d%c`, `DivX%db%d%c`, the `p` packed flag), FFmpeg (`FFmpe%*[^b]b%d`, `FFmpeg v%d.%d.%d / libavcodec build: %d`, `Lavc%d.%d.%d`, `ffmpeg`) and Xvid (`XviD%d`) version strings, restated with a small `sscanf`.
- `ff_mpeg4_workaround_bugs` with `FF_BUG_AUTODETECT`: the FourCC defaults (XVID/XVIX/RMP4/ZMP4/SIPP imply Xvid, DIVX with a plain VOL DivX 4), `FF_BUG_EDGE` (the emulated edge at the picture size instead of the macroblock size) and `FF_BUG_DC_CLIP` for old Xvid, FFmpeg and DivX builds, `FF_BUG_UMP4`, and the switch to the Xvid IDCT (with the matrix and scan permutation change) for any Xvid stream when `-idct` is auto. The quarter-pel and interlace bugs only matter for refused tools; `FF_BUG_IEDGE` moves the Cr emulation buffer by one line without overlapping Cb, so it does not change the output.
- VOP timing: `modulo_time_base`/`vop_time_increment` against the last non-B time, `pp_time`/`pb_time` with the B-frame sanity check (Native skips a B-VOP whose times are out of order; the route refuses those streams), the direct mode scale tables.
- Macroblocks: P (skip, inter 16x16, 4MV, intra with AC prediction and `dquant`), B (skip when the colocated P macroblock was skipped, `modb`, direct with the colocated 16x16 or 4MV vectors, forward/backward/interpolated with the per-row predictors), I; the MCBPC stuffing codes. Blocks: the intra DC VLC below `intra_dc_vlc_thr` (else the DC as the first AC coefficient), the three escapes with `max_level`/`max_run` and the 12-bit third escape clipped to -2048..2047, H.263 inter levels dequantised in the VLC (`2 * qscale * level ± ((qscale - 1) | 1)`), MPEG quantisation with raw levels.
- DC/AC prediction over the `dc_val`/`ac_val` layouts of `ff_mpv_init_context_frame`: the slice-edge 1024 substitutions, the AC rescale by `ROUNDED_DIV` for a different neighbour `qscale`, `ff_h263_clean_intra_table_entries` for non-intra macroblocks and `ff_mpeg4_clean_buffers` per video packet. Vector prediction uses the `motion_val` layout with its zero padding column, including the write of `A = 0` on a slice's first line.
- Slices: `mpeg4_is_resync` after every macroblock (MCBPC stuffing, the stuffing/resync prefix table, the B-VOP continuation over skipped macroblocks), `ff_h263_resync` and `ff_mpeg4_decode_video_packet_header` (with the header extension fields).
- Reconstruction: `put` for intra blocks after `dct_unquantize_h263_intra` (or the MPEG-2 style intra dequantiser, bit-exact variant under `AV_CODEC_FLAG_BITEXACT`), `add` for coded inter blocks (the MPEG-2 style inter dequantiser with its mismatch parity under MPEG quantisation). Motion compensation: 16x16 with the H.263 chroma vector, 8x8 luma blocks with `hpel_motion`'s clipping and the `ff_h263_round_chroma` 4MV chroma vector, `put`/`avg` for B-VOPs and `put_no_rnd` for P-VOPs with `no_rounding`, `emulated_edge_mc` outside the edge positions.
- IDCT: `ff_simple_idct_put/add_neon` with the PARTTRANS permutation for `-idct auto` on darwin-arm64, the C simple IDCT under `-idct simple` or `-cpuflags 0`, the Xvid IDCT (C, no AArch64 version) for Xvid streams unless `-idct` names another algorithm.
- Output: `ff_mpv_frame_start`'s reference rotation; B-VOPs and low-delay pictures come out at once, references one picture later, the last on the flush. A not-coded VOP produces nothing; after a trailing one in a low-delay stream the flush repeats the last reference with the props of the last packet, like `ff_h263_decode_frame`. B-VOPs without a reference are dropped and counted. Packed B-frames (the DivX `p` flag): the VOP after a decoded P-VOP in the same packet is kept and decoded on the next packet (the N-VOP placeholder).

Refused with `Mpeg4UnsupportedError`: quarter-pel, static sprites and GMC (S-VOPs), interlaced video (field prediction, field DCT, interlaced direct mode), data partitioning and RVLC, non-rectangular shapes, scalability, NEWPRED, reduced resolution, the studio profile, quant precisions other than 5 and N-bit video, XVIX and GEOV/GEOX streams, size changes, pictures above the budget and streams that start with a P-VOP (Native outputs its grey dummy reference). Damaged data (invalid codes, `ac-tex damaged`, missing macroblocks, video packets that skip macroblocks, the "slice end not reached" padding heuristics) raises `Mpeg4DecodeError`: Native would conceal it.

## Inputs, routing and the frame clock

- Raw m4v: `-f m4v`, or one undeclared input whose head `mpeg4video_probe` scores 25 or more (retried on 1 MiB like `av_probe_input_buffer2`) and that is not AVI, MP4 or Matroska. The stream is split into parser frames. The demuxer is `AVFMT_NOTIMESTAMPS`, so `ffmpeg_dec.c` drops the timestamps and extrapolates every frame by one frame of the decoder's rate (`avctx->framerate`), while the output rate is `av_guess_frame_rate` of avformat's parser timestamps. These agree only for integer VOL rates (resolution N, one tick per VOP) with consecutive VOP times (not-coded VOPs included) up to 210 fps; other raw streams are refused. The Native encoder's 30000/1001 streams, for example, give a 30000/1 decoder rate against a 29.97 output rate, and Native collapses them.
- AVI: MPEG-4 FourCCs of `riff.c` (the XVID handler sets the XVID tag). Packets carry `dts` = frame number; with the VOL's presentation delay (`!low_delay`) only B-VOP packets get `pts`, as `compute_pkt_fields` does with parsed headers.
- MOV/MP4: `mp4v` sample entries; the esds DecoderSpecificInfo is the extradata, `pasp` or the tkhd display size gives the sample aspect ratio override; edit lists that discard samples, display matrices and other sample entry children are refused. The output rate is `ff_rfps_calculate` over the packet headers.
- Matroska: `V_MPEG4/ISO/SP|ASP|AP` with CodecPrivate as extradata and the display size sample aspect ratio. The rate follows `avformat_find_stream_info`: a DefaultDuration rate strictly between 5 and 1000 fps is `r_frame_rate` from `matroska_parse_tracks` on (so neither the block timestamp spacing nor gaps change it); without one, `tb_unreliable` judges the decoder's VOL rate (`avctx->framerate`, not the Matroska time base), `ff_rfps_calculate` guesses from the block timestamps only when that rate is above 100 or below 5 fps, and otherwise the VOL rate is taken when the stream time base is at least as fine. Without DefaultDuration a guess above 210 fps is refused (`av_guess_frame_rate` would then use find_stream_info's average estimate). Blocks without BlockDuration or DefaultDuration get `compute_frame_duration`'s duration (one VOL frame, rounded down, since the mpeg4video parser is set), and frames still without a duration leave the graph with one frame of the buffersink rate (`ffmpeg_filter.c`).
- Streams whose VOL is out of band (`-flags +global_header` written to raw m4v): under `-f m4v` every packet fails in Native's decoder, nothing is encoded, the output is left empty and the decode error rate gives exit 69; the port writes the same empty file with the same status. Undeclared, `mpeg4video_probe` rejects such a stream and Native's result depends on the other probes (exit 183 when none claims it, while `h261_probe` takes some and decodes them as H.261), so the port refuses it explicitly. A VOL that only appears after rejected packets is refused.

Every packet is decoded once before any output is opened (refusals, the size, the clock). Each frame's timestamp is computed like the CLI: the `pts` of the packet that allocated the picture (`ff_decode_frame_props`), the `dts` of the packet being decoded when it came out, `guess_correct_pts`, then `video_frame_process`'s extrapolation with `video_duration_estimate`, after the demuxer `ts_offset`. The frames then go through `video_sync_process`: VFR for framecrc/framemd5, CFR for rawvideo, VSCFR (no initial duplicates) when the input has only this stream. A second pass decodes again and writes each picture as often as the synchronisation asks.

Outputs: `-f rawvideo`/`.yuv`, `-f framecrc`, `-f framemd5`, with `-frames:v`, `-bitexact`, `-an`, `-map 0:v`, `-pix_fmt yuv420p`, `-threads`. Refused before any output: stream copy, filters, scaling and pixel format conversion (the rawvideo stream would not carry the chroma location and colour description), other encoders, input seeking and `-r`/`-framerate`, decoder option overrides (`-flags`, `-bug`, `-lowres`, ...), other streams unless `-an` drops audio, several video streams, and the linux-x64 profile unless `-cpuflags 0` (its SSE2 IDCTs and dequantisers are not ported).

## Tests

- `tests/unit/mpeg4-video-decoder.test.ts`:
  - the intra and inter RL codes against a brute-force prefix search of the code tables (escape and illegal codes, `max_level`/`max_run`)
  - the Xvid IDCT within one step of the reference inverse DCT over random blocks, and exact for DC-only blocks
  - `splitMpeg4Frames` against a naive restatement and the port encoder's packets; `mpeg4video_probe` scores
  - the port encoder's I/P streams (unaligned sizes, slices, AC prediction, global headers) decoded close to the source with both simple IDCTs
  - not-coded VOPs (dropped, and the repeated last reference after a trailing one), the Xvid IDCT switch and its `-idct` override
  - a synthesized flat I-VOP, the VOL refusals (quarter-pel, interlacing, sprites, GMC, data partitioning, shapes, N-bit, studio, scalability) and the decode errors
- `tests/differential/mpeg4-video-decoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg:
  - 33 raw m4v clips: B-frames 1-3 and `b_strategy`, 4MV, MPEG quantisation, quantisers 1 and 31, AC prediction, 4 and 8 slice contexts, RD macroblock decisions, trellis, rate control, sizes from 8x8 to 352x288 with odd sizes, scrolling crops with long vectors, noise, closed GOPs, bitexact
  - 8 VOL rates (1 to 210 fps) and 6 sample aspect ratios
  - rawvideo, framecrc, frame limits, `-f m4v`, a probed `.bin` name, `-idct simple`/`simpleneon`, `-cpuflags 0`, decoder threads
  - 11 user data rewrites: Xvid builds 50, 12 and 30 (Xvid IDCT, edge and DC clipping), `ffmpeg` and an old FFmpeg build, DivX 4
  - not-coded VOPs in low-delay and B-frame streams, with the trailing repeat
  - 7 AVI files (FMP4, XVID, DX50, DIVX tags, 29.97 fps) to framemd5 and rawvideo, DivX packed B-frames (16x16 and 4MV), dropped frames
  - 9 MOV/MP4/Matroska files (ctts, pasp, aspect, 29.97/23.976 fps, CodecPrivate)
  - 12 Matroska files with widened, tripled or uneven block timestamp spacing at 4 to 120 fps (VOL rates tb_unreliable accepts and rejects), each also with its DefaultDuration voided, to framemd5 and rawvideo; a voided 240 fps file refused
  - 3 raw m4v streams with out-of-band VOLs: exit 69 with an empty framemd5/rawvideo/framecrc output under `-f m4v`, and Native's undeclared 183 (or h261 claim) against the port's refusal
  - 5 files of the port's own mpeg4 encoder
  - 12 refusals (plus the Matroska one above), including quarter-pel, data partitioning, interlacing, the 29.97 and 240 fps raw clocks, a stream cut before its I-VOP, a truncated VOP and the linux-x64 profile
  - the Node CLI launcher
