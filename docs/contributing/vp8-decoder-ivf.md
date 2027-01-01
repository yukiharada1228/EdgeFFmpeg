# VP8 decoder and the IVF demuxer/muxer

This ports the VP8 paths of the pinned FFmpeg 9.0.2 `vp8` decoder (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and the On2 IVF container:

- `libavcodec/vp8.c` (VP8 only, `is_vp7 = 0`): the frame header, the macroblock modes and motion vectors, the tokens, reconstruction, the loop filters and the reference handling of `vp78_decode_frame`
- `libavcodec/vp8dsp.c`: the C transforms, loop filters and motion compensation; `libavcodec/aarch64/vp8dsp_neon.S`: the lane arithmetic of the NEON IDCT and WHT
- `libavcodec/vpx_rac.h`, `vpx_rac.c`, `vp89_rac.h`: the boolean decoder
- `libavcodec/vp8data.h`, `vp8data.c`: the tables (extracted by `tools/codecs/vp8/generate-tables.mjs`)
- `libavcodec/h264pred.c`, `h264pred_template.c`: the predictors `ff_h264_pred_init` installs for VP8
- `libavcodec/vp8_parser.c`: key frame flags and dimensions
- `libavformat/ivfdec.c`, `libavformat/ivfenc.c`

Notices: `packages/avcodec/NOTICE-VP8-DECODER`, `packages/containers/NOTICE-IVF`, `packages/avformat/NOTICE-VP8-IVF`.

Capabilities, all `partial`: `decoder.vp8`, `codec.vp8`, `demuxer.ivf`, `muxer.ivf`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/vp8/decoder.ts` | `Vp8Decoder` (`decode(packet)`, `flush()`), `Vp8DecodeError` (kinds `packet` and `partial`), `vp8FrameHeaderInfo` (the parser fields). |
| `packages/avcodec/src/vp8/range-coder.ts` | `Vp8RangeCoder`: `ff_vpx_init_range_decoder`, `vpx_rac_renorm`, `vpx_rac_get_prob`, `vpx_rac_is_end`, `vp89_rac_get_uint`/`_tree`, `vp8_rac_get_sint`/`_nn`. |
| `packages/avcodec/src/vp8/dsp.ts` | WHT, IDCT (C and NEON), DC add, the normal/simple loop filters, `put_vp8_epel`/`put_vp8_bilinear` and `emulated_edge_mc`. |
| `packages/avcodec/src/vp8/pred.ts` | The VP8 4x4, 8x8 and 16x16 intra predictors. |
| `packages/avcodec/src/vp8/tables.ts` | Generated tables. |
| `packages/containers/src/ivf.ts` | `ivfProbeScore`, `parseIvfHeader`, `openIvfFile`, `ivfFileHeader`, `ivfFrameHeader`, `muxIvf`. |
| `packages/avformat/src/vp8-ivf.ts` | `routeVp8Ivf`: the IVF input route, the Matroska VP8 route, decoding to rawvideo/framecrc/framemd5 and stream copy into IVF. |
| `packages/avformat/src/index.ts` | Calls `routeVp8Ivf` after the YUV4MPEG route. |

## Decoder

- The boolean decoder reads the whole padded packet like the C pointers. A partition's last 16-bit refill can read the first byte of the next partition, or of the 64 zero padding bytes. `vpx_rac_is_end` counts the checks made after the data ran out.
- Frame header:
  - key frame start code and dimensions. The `hscale`/`vscale` bits are only reported, because Native only logs them.
  - colour space and clamping bits
  - segmentation: map probabilities, absolute or delta quantizer and filter data
  - filter type, level and sharpness, and the loop filter delta updates
  - 1/2/4/8 token partitions and `vp8_get_quants` with the 155/100 Y2 AC factor and the clamps
  - `update_refs` and `ref_to_update` (golden/altref refresh or copy), sign bias
  - `refresh_entropy_probs`: probabilities updated after the save are discarded at the end of the frame, while the segment probabilities persist
  - `refresh_last`, the token probability updates, the skip probability, the inter frame probabilities and the MV probability updates
  - the extra renormalisation that records the hwaccel coder state
- Macroblocks use the single-threaded layout (`mb_layout` 0). That is what Native's default frame threading and `-threads 1` run. The rolling array of `mb_width + 2 * mb_height + 1` macroblocks gives top = `mb + 2`, top-left = `mb + 1` and left = `mb - 1`. The top row and the left column are zeroed as in the C code.
  - Segment ids are read when `update_map` is set, otherwise inherited from the previously decoded frame's map. A frame without segmentation leaves its own map at zero.
  - `vp8_decode_mvs`: near/nearest counting with the SWAR sign-bias negation, the int16-clipped MV bounds, `decode_splitmvs` with the `get_submv_prob` contexts, and int16 wrapping of the vector sums.
  - Tokens: `decode_block_coeffs_internal` with the zigzag scan and the DCT extra bits. Dequantised coefficients wrap as `int16_t`. The non-zero contexts use the 9-entry top/left arrays, and a macroblock that codes no coefficient becomes skipped.
- Reconstruction:
  - `intra_predict` with the VP8 edge rules and the 127/129 edges (copy buffer for edge 4x4 blocks, the top-right of the right-edge macroblocks). With the loop filter on, the unfiltered top border is swapped in (`xchg_mb_border`, `backup_mb_border` before each macroblock is filtered).
  - `inter_predict` for 16x16, 16x8, 8x16, 8x8 and 4x4 splits, with the averaged chroma vectors of 4x4 splits. Profile 3 masks the chroma vectors to full pixels.
  - Motion compensation uses the six-tap filter (profile 0) or the bilinear filter (profiles 1+), with `emulated_edge_mc` against the 16-aligned coded size.
  - `idct_mb`, `filter_level_for_mb`, `filter_mb` and `filter_mb_simple`, with the hev threshold table chosen by key frame and the sharpness-limited interior limit.
- References: `vp8_find_free_buffer`/`next_framep`. Golden and altref follow the refresh/copy flags, and invisible frames still become the previous frame for the next segment map. An inter frame without all three references raises `Vp8DecodeError` ("Discarding interframe without a prior keyframe!").
- DSP: on darwin-arm64 the reference runs the NEON functions that `ff_vp8dsp_init_aarch64` installs. Motion compensation, the loop filters and the DC-only adds give the C results for every input. `ff_vp8_idct_add_neon` and `ff_vp8_luma_dc_wht_neon` keep their second-pass sums in 16-bit lanes (and add the pixels with `uaddw`/`sqxtun`). Their results therefore differ from the C `int` sums once the coefficients overflow int16, which happens in synthesized streams with large coefficients. `Vp8Decoder({arithmetic:'neon'})` reproduces the lanes, and `'c'` is the C reference that the linux-x64 pin (`--disable-x86asm`) runs. The CLI picks it from `pixelArithmetic`.

## Inputs and routing

- IVF: `-f ivf`, or an undeclared input whose first 32 bytes the ivf probe accepts ("DKIF", version 0, header length 32; score 98). The probe runs for `.ivf` names and for the VP8 outputs.
  - The codec tag goes through `ff_codec_bmp_tags`, including the upper-case second pass.
  - The time base is the header's rate/scale reduced like `avpriv_set_pts_info`, and pts are the frame headers' int64 values.
  - Truncated or empty frames and decreasing timestamps are refused.
- WebM/Matroska: an undeclared (matroska probe 100) or declared `matroska`/`webm` input with one `V_VP8` video track, or one VP8/VP9 video track for IVF output. The tracks are planned by the WebM stream-copy planner: DefaultDuration is required, Colour on VP8, AlphaMode and block additions are refused. Timestamps come from `matroskaDemuxedPackets`.
- Decoding (output `-f rawvideo`/`.yuv`, `-f framecrc`, `-f framemd5`, encoder rawvideo):
  - Every packet is decoded once before the output is opened, so refusals, the frame count and the size are known first. A second pass decodes again while writing.
  - Frames keep their packet pts and duration (`video_duration_estimate` only extrapolates missing pts), shifted by the demuxer `ts_offset` (the format start time).
  - Frame rate: IVF time bases that `tb_unreliable` accepts (1/5..1/100 s) give `r_frame_rate` = 1/time base, and the packets last one tick. Matroska time bases are unreliable, so `ff_rfps_calculate` runs (through the rate probe shared with MOV), with `avg_frame_rate` from DefaultDuration for `av_guess_frame_rate`.
  - The encoder time base is 1/frame rate. `video_sync_process` runs as cfr for rawvideo, duplicating frames into the gaps that invisible altref frames leave, and as vfr for framecrc/framemd5, keeping the gaps. The framemd5 SAR is the Matroska display-size `sar_override` (0/1 for IVF).
  - Accepted options: `-frames:v`/`-vframes`, `-pix_fmt yuv420p`, `-map 0:v` (or `0`, `0:v:0`, `0:<track index>`; one `-map` only), `-an`, `-bitexact`. `-threads` and `-thread_type` (input and output) do not change Native's output and are accepted.
- Stream copy into IVF (`-f ivf` or `.ivf` with `-c copy`):
  - VP8 or VP9 from IVF or WebM/Matroska. The header takes the input codec parameters' width/height (the IVF header or PixelWidth/PixelHeight, not the bitstream) and the input stream time base, and the frame count is the number of copied packets.
  - Packets are shifted by `ts_offset`, and packets before the first key frame are dropped (the vp8/vp9 parser key flags), as `of_streamcopy` does. `-frames:v` applies.
  - For VP9, the `vp9_superframe` filter passes superframes and visible frames through. A lone invisible frame, which the filter would merge, is refused.

## Refusals

Refused before any output, with the reason in the message:
- VP7 (IVF tags VP70/VP71)
- VP9/AV1 decoding, and AV1 IVF output (`av1_metadata td=insert` rewrites every temporal unit through CBS)
- inter frames before the first key frame, and packets Native drops with a decoding error (header errors, invalid partitions)
- partitions that run out mid-frame. Native ignores the `execute2` status and emits the frame with the remaining rows undecoded (uninitialised picture memory).
- the clamping_type bit (`fullrange`). `vp8_decode_update_thread_context` does not copy it, so with Native's default frame threads only the key frame's thread tags its pictures full range, and the filter graph converts the others. The output depends on the CPU count.
- size changes, filters/scaling/pixel conversion, `-ss`/`-t`/`-to`, `-filter_complex`
- IVF time bases outside 1/5..1/100 s for decoding (the packet durations and frame rate would come from `find_stream_info`'s estimation)
- Matroska VP8 with other streams that the output would map (use `-an`), and several video tracks
- more than one `-map` (each adds its own output stream in Native), `-map 0:N` where N is not the VP8 track's stream index (Matroska files whose stream 0 is audio), and `-map 0` when another stream is not disabled by `-an`/`-sn`/`-dn`
- stream copy to other muxers, encoding to IVF, non-increasing copy timestamps (which `mux_fixup_ts` rewrites)

## Fixtures

`tests/fixtures/vp8/` holds 20 IVF files encoded by a separate FFmpeg 9.0.2 with libvpx, because the pinned build has no VP8 encoder. It also holds five WebM/Matroska files remuxed from them by the pinned reference. `generate.mjs` regenerates them and `manifest.json` pins their SHA-256. The corpus covers:
- key frames and golden/altref refreshes and copies
- a two-pass auto-alt-ref stream with an invisible frame
- realtime segmentation with per-frame map updates
- profiles 1-3 (bilinear, simple filter, full-pixel chroma)
- 2/4/8 partitions and sharpness
- q 0 and 63
- 65x47, 33x151, 17x9, 16x16 and 2x2 pictures
- panning windows with out-of-frame references
- noisy `-deadline best` content
- an Opus track and a 300 ms first timestamp

`tests/helpers/vp8-synth.ts` synthesizes streams by decoding with recording boolean decoders: a scripted header, then random decisions drawn with the probabilities the decoder asks for. It then writes the recorded symbols with the libvpx boolean encoder. This reaches what libvpx does not write: segment maps kept across frames, absolute segment data, loop filter delta updates, discarded probability updates, sign bias and reference copies, invisible frames, `hscale`/`vscale` bits, 1x1 pictures and coefficients that overflow the NEON IDCT lanes.

## Tests

- `tests/unit/vp8-decoder-ivf.test.ts`:
  - the boolean decoder against the libvpx boolean encoder, and the end-of-data counting
  - the IDCT and WHT against the RFC 6386 restatements (C and NEON on stream-range coefficients), and the NEON lane wrap on overflowing ones
  - the loop filters against the RFC 6386 filters, motion compensation against two-pass six-tap and bilinear restatements, and intra prediction against the RFC subblock/macroblock predictors
  - synthesized streams decoding to their recording decode
  - the error kinds and the parser fields
  - IVF probe, header, walk and mux bytes
  - CLI routing and refusals
- `tests/differential/vp8-decoder-ivf.test.ts`, byte-exact against the pinned Native ffmpeg:
  - all 20 IVF fixtures to framemd5
  - rawvideo/framecrc/frame-limit/thread-option/declared-format commands
  - patched IVF time bases: sparse pts in a 1/30 time base, a pts offset, a 2/20 time base, mismatching header dimensions with a lower-case tag
  - six WebM/Matroska files to framemd5 and rawvideo
  - eight synthesized eight-frame streams in four profiles and sizes down to 1x1
  - VP8/VP9 stream copy into IVF from IVF, WebM and Matroska, including the leading non-key drop, offsets, limits and VP9 with Opus
  - the refusals
  - the Node CLI launcher
