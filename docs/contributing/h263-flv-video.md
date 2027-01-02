# H.263 and Sorenson Spark (FLV1) decoders, and the FLV1 encoder

This ports, from the pinned FFmpeg 9.0.2 sources at commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, the default-option paths of three codecs of the h263 family:

- the `h263` decoder (`AV_CODEC_ID_H263`) for baseline H.263 (H.263v1 pictures without the optional modes), with the raw `h263` demuxer and the h263 parser;
- the `flv` decoder (`AV_CODEC_ID_FLV1`, Sorenson Spark / Sorenson H.263) for the FLV1 video of FLV files;
- the `flv` encoder, into the `flv` muxer (whose default video codec it is).

Sources:

- `libavcodec/ituh263dec.c`: `ff_h263_decode_picture_header` (the H.263v1 branch), `h263_decode_gob_header`, `ff_h263_resync`, `h263_decode_dquant`, `h263_decode_block`, `ff_h263_decode_mb` (I and P pictures)
- `libavcodec/flvdec.c`: `ff_flv_decode_picture_header`; `libavcodec/flvenc.c`: `ff_flv_encode_picture_header`
- `libavcodec/h263dec.c`: `ff_h263_decode_init`, `decode_slice`, `ff_h263_decode_frame`; `libavcodec/h263_parser.c`
- `libavcodec/mpegvideo_dec.c` (`ff_mpv_frame_start`, `ff_mpv_alloc_dummy_frames`, `add_dequant_dct`) and `libavcodec/mpegvideo_unquantize.c` (`dct_unquantize_h263_inter_c`)
- `libavcodec/ituh263enc.c` (`flv2_encode_ac_esc`, the `AV_CODEC_ID_FLV1` case of `ff_h263_encode_init`) and the `AV_CODEC_ID_FLV1` branches of `libavcodec/mpegvideo_enc.c`
- `libavformat/h263dec.c` (`h263_probe`), `libavformat/rawdec.c`, `libavformat/format.c` (`av_probe_input_buffer2`), `libavformat/demux.c` (`ff_rfps_calculate`, `get_std_framerate`), and the FLV1 parts of `libavformat/flvdec.c` and `libavformat/flvenc.c`

Nothing of the shared cores is rewritten. The decoders extend the [mpeg4 decoder](mpeg4-video-decoder.md) (`Mpeg4VideoDecoder`, whose members became protected, with one new hook, `dequantizeInter`): its MPV state, `ff_h263_pred_motion`, `ff_h263_decode_motion`, the FMT_H263 motion compensation with emulated edges, the H.263 intra dequantiser, the NEON and C simple IDCTs and the output pictures are reused as they are. The FLV1 encoder is the [h263 encoder](h263-video-encoder.md) with the `AV_CODEC_ID_FLV1` values of `MpegVideoEncoderVariant` and its own picture header and escape; the macroblock syntax and the mpegvideo_enc core are unchanged. The decoded-video CLI pipeline (two decoding passes before any output, `guess_correct_pts`, `video_duration_estimate`, `av_guess_frame_rate`, the CFR/VSCFR/VFR sync and the rawvideo/framecrc/framemd5 muxers) is the one of `packages/avformat/src/mpeg4-video-input.ts`.

Notices: `packages/avcodec/NOTICE-H263-DECODER`, `packages/avcodec/NOTICE-FLV-ENCODER`, `packages/avformat/NOTICE-H263-DECODER`, `packages/avformat/NOTICE-FLV-ENCODER`, and lines in `packages/avcodec/NOTICE-H263-ENCODER` and `packages/containers/NOTICE-FLV`.

Capabilities, all `partial`: `decoder.h263`, `decoder.flv`, `encoder.flv`; the notes of `demuxer.h263`, `demuxer.flv` and `muxer.flv` describe the FLV1 and raw h263 additions.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/h263/decoder.ts` | `H263VideoDecoder` (`codec: 'h263' \| 'flv'`): the H.263v1 and FLV picture headers, the GOB resync loop, `ff_h263_decode_mb`, `h263_decode_block` with both escape families, the droppable and dummy-reference rules; `splitH263Frames` (the h263 parser). |
| `packages/avcodec/src/h263/encoder.ts` | `FlvVideoEncoder` (`H263VideoEncoder` with `codec 'flv'`): `ff_flv_encode_picture_header`, `flv2_encode_ac_esc`, the FLV1 variant and `flvSizeError`. |
| `packages/avcodec/src/mpeg4/decoder.ts` | Members protected; `Mpeg4Picture` exported; `dequantizeInter` (MPEG quantisation only for mpeg4). |
| `packages/avformat/src/h263-video-input.ts` | `routeH263Video`: `-f h263` and probed raw streams (`h263Probe`, the probe loop), FLV files whose video is FLV1 (`flvFrameRate`). |
| `packages/avformat/src/mpeg4-video-input.ts` | `decodeStream` takes an optional `decoder` (h263/flv) and exports its helpers. |
| `packages/avformat/src/h263-video-output.ts` | `wantsFlvVideo`, the flv options and open checks, and the FLV output through `writeFlv`. |
| `packages/avformat/src/mpeg-video-output.ts` | Routes `-c:v flv` / `.flv` encodes; h263p stays refused. |
| `packages/containers/src/flv/demux.ts`, `mux.ts` | FLV codec id 2 (`flv1`): demuxed with `flv_same_video_codec`, muxed with the one-byte tag header and videocodecid 2, no sequence header or end tag. |
| `packages/avformat/src/flv-input.ts` | FLV1 streams for the decode route; the copy, remux and listing routes refuse them. |

## Decoders

### Headers

H.263 (`ff_h263_decode_picture_header`): the 22-bit start code is searched at byte positions, the temporal reference is unwrapped into `picture_number`, PTYPE must have the marker and the H.263 id bits, the source format gives the size (format 0 fails), the coding type, and the Annex D/E/F/G bits: SAC fails like Native (`H.263 SAC not supported`), long vectors, advanced prediction (OBMC) and PB-frames are refused with `Mpeg4UnsupportedError` because Native decodes them. PLUSPTYPE (format 6 or 7) pictures are refused. The stream gets the 12:11 sample aspect ratio and the 30000/1001 frame rate; `gob_index` follows `H263_GOB_HEIGHT`. Without `AV_CODEC_FLAG2_CHUNKS`, a picture needs one bit per 8 macroblocks. PEI bytes are skipped.

FLV (`ff_flv_decode_picture_header`): the 17-bit start code, the escape format (0: the H.263 escape, 1: the FLV 7/11-bit escapes; anything else is `Bad picture format`), the temporal reference, the size code (8-bit or 16-bit custom sizes or the five fixed sizes; codes 7 and the sizes `av_image_check_size` rejects fail), the picture type with types 2 and 3 as droppable P pictures, the deblocking flag (ignored: no loop filter is applied), the quantizer and the PEI bits. FLV1 leaves the sample aspect ratio at 0/1 and sets no frame rate.

### Pictures and references

`ff_mpv_frame_start`: every non-B picture moves `next_pic` to `last_pic`; a droppable picture does not replace `next_pic`. `ff_h263_decode_frame` returns a droppable picture undecoded while `last_pic` is empty (that is, also right after the first I picture). An inter picture without a reference predicts from the dummy frame `ff_mpv_alloc_dummy_frames` colours with luma 16 and chroma 128 (`warning: first frame is no keyframe`). `color_frame` paints only the visible width x height (and the rounded-up chroma); the padding out to the macroblock grid keeps the zeroed `av_buffer_allocz` pool memory, which vectors near the right and bottom edges of FLV1 sizes that are not multiples of 16 read. The decoders are low delay: every decoded picture is output at once.

### Slices and macroblocks

`decode_slice` resets `first_slice_line` and the resync position at each slice; the vector prediction is the shared `ff_h263_pred_motion` with those rules. The per-macroblock end-of-slice check of `ff_h263_decode_mb` (16 zero bits, or the zero bits left before the end) ends a slice; `ff_h263_resync` then reads a GOB header (GBSC with GSTUFF zeros, GN times `gob_index`, GFID, GQUANT) at the current position or by a byte-aligned search from the slice start. A GOB that does not continue at the next macroblock (concealment), the screen end without a slice end (the padding-bug heuristics) and FLV slices that end early (FLV1 has no GOBs) are refused.

Macroblocks: COD, MCBPC with the stuffing codes (9 in I pictures, 20 in P pictures), CBPY (inverted for inter macroblocks), DQUANT over `{-1, -2, 1, 2}` with `ff_set_qscale`'s clip, one 16x16 vector or four 8x8 vectors (MCBPC 16..19, accepted whatever the PTYPE says, like Native), and intra macroblocks in P pictures. `h263_decode_block`: the 8-bit intra DC with 255 as 128 (0 and 128 are only logged), `ff_h263_rl_inter`, and the escape: `last`, `run` and an 8-bit level, extended to 5 + 6 bits when the level is -128 (the form the h263 encoder writes for levels of 128 and above); in FLV pictures with escape format 1, `is11`, `last`, `run` and a 7-bit or 11-bit signed level. Levels stay unscaled until `add_dequant_dct` applies `dct_unquantize_h263_inter_c`; intra blocks use the MPEG-1 DC scale (8) of `ff_h263_decode_init`.

### Inputs and the frame clock

Raw H.263 (`-f h263`, or an undeclared `.h263`/`.263`/`.h_263` input that starts with a picture start code, as the h263 muxer writes it, which `h263_probe` claims once no container probe does; other names and streams with leading bytes need `-f h263`, since the route opens undeclared inputs only under those names, like the named raw video routes): the h263 parser cuts packets where the next byte-aligned start code begins; the demuxer has no timestamps (`AVFMT_NOTIMESTAMPS`), so the frames are timed by the decoder's 30000/1001 (`codec_framerate` gives the packet durations `ff_rfps_calculate` turns into r_frame_rate, which `av_guess_frame_rate` keeps over the demuxer's 25 fps). The probe follows `av_probe_input_buffer2`: buffers from 2048 bytes doubling to 1 MiB, accepted above score 25, or above 0 at the maximum or once the whole file was read.

FLV (`-f flv`, or an undeclared `.flv` input `flv_probe` claims): the FLV1 stream's packets carry their millisecond timestamps. The frame rate ffmpeg uses is the r_frame_rate of `find_stream_info`; this port accepts streams of at least 4 frames whose onMetaData framerate is nearest to one of the `get_std_framerate` rates and whose timestamps are exactly that rate's frame times rounded to milliseconds (both `ff_rfps_calculate` paths, `duration_gcd` and the least-error standard rate, then agree), and refuses the others. Audio streams must be excluded (`-an`, `-map 0:v`, or a rawvideo output), as in the mpeg4 route.

Outputs: rawvideo (`.yuv` or `-f rawvideo`), framecrc and framemd5 with `-frames:v`, `-bitexact`, `-map 0:v`, `-an`; input `-c:v h263`/`-c:v flv`, `-idct` and `-cpuflags 0` (the C simple IDCT). The linux-x64 profile (SSE2 IDCT) is refused.

## FLV1 encoder

Selected by `-c:v flv`, or by the `flv` muxer's default video codec (`.flv`, `-f flv`), for `-f lavfi` video sources and declared rawvideo input. The differences from the h263 encoder:

- `ff_mpv_encode_init`: `me.unrestricted_mv` 1 (vectors may leave the picture, `frame_end` pads the references with `draw_edges`), no GOBs, low delay; the only size check is `FLV does not support resolutions above 16bit` (EINVAL), before the qmin/qmax check, so any size up to 65535x65535 (including odd sizes) is encoded. The B-frame, qpel, interlacing, closed GOP and low delay failures are the h263 ones.
- `ff_h263_encode_init`: `min_qcoeff`/`max_qcoeff` -1023/1023 (so the qscale-3 lift of rate-controlled I pictures never applies).
- `ff_flv_encode_picture_header`: start code 1 (17 bits), escape format 1, the temporal reference `picture_number * 30 * time_base.num / time_base.den` modulo 256, the size code (2..6 for 352x288, 176x144, 128x96, 320x240 and 160x120, else 0 with 8-bit or 1 with 16-bit width and height), the picture type, deblocking flag 1, the quantizer and no extra information.
- `flv2_encode_ac_esc`: `0, last, run, 7-bit level` for levels below 64, `1, last, run, 11-bit level` otherwise.

The flv muxer writes the packets (held first, since `flv_write_trailer` backfills the duration and file size) with `mux_fixup_ts` rescaling the encoder time base to milliseconds, one-byte video tag headers (codec id 2 with the key or inter frame type), onMetaData with width, height, videodatarate (the encoder bit rate / 1024, also with `-q:v`), framerate, videocodecid 2, the `encoder` tag (removed by `-bitexact`/`-fflags +bitexact`) and the backfilled duration and filesize, and no end-of-sequence tag.

Options are those of the h263 route except the h263-only `-obmc`/`-mb_info` and `-flvflags`, which are refused. Four-vector macroblocks (`-flags +mv4`, which Native accepts for FLV1), trellis, RD macroblock decisions, two-pass, VBV, other muxers, full-range input and the linux-x64 profile are refused before any output.

## Verification

`tests/unit/h263-video-decoder.test.ts` restates the two decoders independently (clause 5 syntax, the FLV header and escapes, median prediction with the GOB rules, bilinear half-pel prediction from references clamped at the macroblock-aligned size, the H.263 dequantisation, the C simple IDCT, the droppable and dummy-reference rules, with the dummy's zero macroblock padding) and compares them on synthetic streams that exercise every macroblock kind, stuffing, DQUANT, GOB headers with GSTUFF, both escape families with the level extension, PEI bytes and all FLV size codes, and on the port encoders' own output; it also restates the h263 parser split, `h263_probe` (over a BigInt window), the r_frame_rate model, the FLV picture header fields, the FLV1 muxer/demuxer tags and the option routing.

`tests/differential/h263-flv-video.test.ts` compares every byte against the pinned darwin-arm64 Native ffmpeg: 13 raw H.263 streams Native encodes (all five sizes, quantisers 1 and 31, GOB headers at three sizes, 4MV, intra-only, rate control, one picture, moving crops) probed and declared, framecrc/rawvideo/frame limits/decoder and IDCT options and two streams that start with a P picture; 17 FLV1 files (every size code including odd and 16-bit sizes, quantisers 1 and 31, 4MV, intra-only, rates 30, 30000/1001, 24, 12.5, 60 and 25) and the FLV1 output options, droppable pictures early and late, three FLV1 files cut to start at a P picture (100x50, 101x51 and 176x144), and an FLV with adpcm_swf audio with `-an`, `-map 0:v` and rawvideo; 18 lavfi and 15 rawvideo encodes to FLV (fixed quantisers, rate control, GOPs, odd sizes, the 11-bit escape range, long vectors) with Native framemd5 decodes, 25 option commands and `-cpuflags 0`, the port's own output decoded back, the seven `ff_mpv_encode_init` failures with message and status, 19 refusals (including the FLV1 and raw H.263 `-pix_fmt` refusals), the linux-x64 refusals and the Node CLI launcher (five commands and a failure).
