# H.263 baseline video encoder and the raw h263 muxer

This ports the default-option path of the pinned FFmpeg 9.0.2 `h263` encoder, from commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`: baseline H.263 (H.263-1996, no annexes) I and P pictures at the five standard picture sizes, from yuv420p input.

- `libavcodec/ituh263enc.c`: `h263_encode_picture_header` (the H.263v1 branch), `h263_encode_mb` for I and P macroblocks, `h263_encode_block` and the `AV_CODEC_ID_H263` parts of `ff_h263_encode_init`
- `libavcodec/rl.c`/`rl.h`: `ff_rl_init` (`index_run`, `max_level`) and `get_rl_index` over `ff_h263_rl_inter`
- `libavcodec/mpegvideo_enc.c`: the `AV_CODEC_ID_H263` branches of `ff_mpv_encode_init`, `encode_picture` and `write_slice_end`
- the raw `h263` muxer of `libavformat/rawenc.c`, plus H.263 in the existing mov, 3gp and 3g2 muxers (`libavformat/movenc.c`)

Everything else is the mpegvideo_enc core that [the mpeg4 encoder](mpeg4-video-encoder.md) already ports: the low-delay picture queue, the EPZS motion estimation, the one-pass rate control, `dct_quantize_c` with the H.263 biases, the H.263 dequantizers and the reconstruction. `packages/avcodec/src/mpeg4/encoder.ts` groups the codec switches of `ff_mpv_encode_init` in `MpegVideoEncoderVariant` and makes its members protected, and `H263VideoEncoder` subclasses it with the H.263 values and its own picture header, macroblock and block syntax. The MPEG-4 behaviour is unchanged (its differential suite still passes byte-exact).

Notices: `packages/avcodec/NOTICE-H263-ENCODER`, `packages/avformat/NOTICE-H263-ENCODER` (and a line in `packages/containers/NOTICE-MOVENC`).

Capabilities, all `partial`: `encoder.h263`, `codec.h263`, `muxer.h263`. The h263p encoder is not part of this work; the h263 decoder and the flv (Sorenson H.263) encoder and decoder are described in [H.263 and FLV1 video](h263-flv-video.md).

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/h263/encoder.ts` | `H263VideoEncoder`: the picture header, `h263_encode_mb`/`h263_encode_block`, `get_rl_index`; `h263SizeError`, `h263SourceFormat`, `H263_FORMATS`. |
| `packages/avcodec/src/mpeg4/encoder.ts` | `MpegVideoEncoderVariant` (unrestricted vectors, flip-flop rounding, `h263_pred`, `fcode_tab`, `min/max_qcoeff`, DC scale tables), protected members, `writeSliceEnd`, the qscale-3 rule of `encode_picture`; `BitWriter` exported. |
| `packages/avformat/src/h263-video-output.ts` | Encoder selection, option parsing, the `ff_mpv_encode_init` failures in their order, refusals, and `writeH263Video` (raw h263 and the MOV family). |
| `packages/avformat/src/mpeg-video-output.ts` | Routes H.263 (and FLV1) requests through the MPEG video session; refuses `-c:v h263p`; the h263 muxer's codec check for MPEG-1/2. |
| `packages/avformat/src/mpeg4-video-output.ts` | `-c:v mpeg4` to `.h263`/`-f h263` fails after the encoder opened, like the m1v/m2v check. |
| `packages/containers/src/mp4/mov-variant.ts` | The `h263` codec: `d263` and `fiel` in the sample entry. |
| `packages/cli/src/index.ts` | Adds `-obmc` and `-mb_info` (only to refuse their non-default values). |

## Routing

The encoder is selected by `-c:v h263`, or by the default video codec of the `h263` muxer (`.h263`, `-f h263`) and of the `3gp` and `3g2` muxers (`.3gp`, `.3g2`). MOV needs `-c:v h263` (its default is mpeg4). The route serves a `-f lavfi` video source (or a zero-input `-filter_complex` testsrc graph) and declared rawvideo input, like the MPEG-1/2 and MPEG-4 routes: the output is rewritten to rawvideo and the backend passes its yuv420p frames to the attached session. The raw muxer and the MOV family are CFR outputs, as in ffmpeg.

Muxers that cannot take the stream fail in `avformat_write_header`, after the encoder opened, with Native's message and exit 234: mp4, ipod (`.m4v`) and psp (`Could not find tag for codec h263 in stream #0, codec not currently supported in container`), and the raw m4v, mpeg1video and mpeg2video muxers (`FF_OFMT_FLAG_ONLY_DEFAULT_CODECS`). The h263 muxer likewise fails for `-c:v mpeg4` (after the mpeg4 encoder opened) and for `-c:v mpeg1video`/`mpeg2video`.

## Encoder

### Open checks

`ff_mpv_encode_init` fails with `AVERROR(EINVAL)` (exit 234) in this order, and the port keeps it: negative `-bf` (`max b frames must be 0 or positive ...`), `-bf` above 0 (`B-frames not supported by codec`; values above 16 are first clamped with a warning), `-obmc 1` with `-mbd` other than simple, `+qpel`, sizes above 2048x1152, sizes that are not multiples of 4, `+ildct`/`+ilme` (`interlacing not supported by codec`), `+cgop` (AVERROR_PATCHWELCOME, 176), `+low_delay`, invalid `-qmin`/`-qmax`, and finally any size other than 128x96, 176x144, 352x288, 704x576 and 1408x1152:

```
The specified picture size of WxH is not valid for the H.263 codec.
Valid sizes are 128x96, 176x144, 352x288, 704x576, and 1408x1152. Try H.263+.
```

The checks before the size checks fail while parsing the options; the others wait for the frame size the backend reports, before the output is opened.

### Differences from the MPEG-4 core

- `me.unrestricted_mv` is 0: the search keeps vectors inside the 16-aligned picture (`get_limits`) and `frame_end` does not pad the references.
- `fcode_tab` is the default one (all 1), so `f_code` is 1 and `ff_fix_long_mvs` (range `16 << 1` half-pels) turns macroblocks with vectors beyond -16..15.5 pixels intra.
- No flip-flop rounding (`no_rounding` stays 0), no `h263_pred` (no DC/AC prediction, no `ff_h263_clean_intra_table_entries`).
- The DC scale is `ff_mpeg1_dc_scale_table` (8 at every qscale), so the intra DC is quantized by 64.
- `min_qcoeff`/`max_qcoeff` are -127/127: `clip_coeffs` clips the AC levels when the quantizer overflows, and the rate-controlled I pictures are coded at qscale 3 when the estimate is below 3 (`encode_picture`'s "reduce clipping problems"). The lift is keyed on `AV_CODEC_FLAG_QSCALE`, as is `fixed_qscale` in `ff_mpv_encode_init`: `-flags +qscale` without a usable `-q:v` (none, or a negative one) encodes every picture at `frame->quality = global_quality = 0`, that is qscale `-qmin`, with no rate control and no lift.
- One slice context: the h263 encoder has no `AV_CODEC_CAP_SLICE_THREADS`, so `-threads` has no effect, `rtp_mode` stays 0 and no GOB headers are written.
- `write_slice_end` only flushes to the byte boundary (no MPEG-4 stuffing).

### Picture header

PSC (22 bits), TemporalReference = `picture_number * 1800000 * time_base.num / (60060 * time_base.den)` truncated, modulo 256 (the H.263v1 clock of 29.97 Hz), PTYPE (marker, H.263 id, split screen/camera/freeze off, the source format, the coding type, UMV/SAC/advanced prediction/PB off), PQUANT, CPM 0 and PEI 0.

### Macroblocks and blocks

P macroblocks with no coded block and a zero vector are skipped (COD 1). Coded macroblocks write MCBPC (the inter table, intra at +4 in P pictures, the intra table in I pictures), CBPY (inverted for inter), and for inter the MVD pair against `ff_h263_pred_motion` with `f_code` 1. Intra blocks write the DC as 8 bits, clamped to 1..254 (the clamped value is also what the reconstruction uses) with 128 written as 0xff; the coefficients use `ff_h263_rl_inter` with a sign bit, or the escape (0000011, LAST, RUN in 6 bits, LEVEL in 8 bits).

## Outputs

- Raw h263 (`.h263`, `-f h263`): packets back to back.
- MOV (`-c:v h263 .mov`), 3GP (`.3gp`) and 3G2 (`.3g2`): the `h263` (MOV) or `s263` (3GP/3G2) sample entry with `d263` (vendor FFMP, level 10, profile 0), `fiel` for the progressive field order ffmpeg gives the encoder, `pasp` for a sample aspect ratio, the `Lavc63.1.102 h263` (bitexact: `Lavc h263`) compressor name in MOV mode, in MOV mode `tapt` for a non-square stream aspect ratio, and the timescales of the MPEG-4 route. The packets are held within the resident budget because the index follows the media.

## Refusals and known differences

These are refused as not implemented, after Native's open checks and before any output:
- `-obmc 1`, `-mb_info`, `+mv4`, two-pass, `-trellis`, `-mbd bits/rd`, codec flags other than bitexact, aic and global_header (which do not change the h263 stream), `-qmax` above 31
- `-ps` (GOB headers), `-maxrate`/`-bufsize`, `-profile`/`-level`, the other mpegvideo and rate-control options, muxer options (`-movflags`, `-brand`, ...) and metadata
- full-range yuvj input and `-pix_fmt` other than yuv420p
- other muxers Native accepts for H.263 (matroska, avi, mpegts, framemd5, ...), audio streams
- `-c:v h263p` and `-c:v flv`
- the linux-x64 profile (its SSE2 fdct, quantizer and IDCT are not ported; `-cpuflags 0` selects the C path there)
- inputs other than lavfi sources and declared rawvideo

## Tests

- `tests/unit/h263-video-encoder.test.ts`:
  - `get_rl_index` restated by searching `ff_h263_rl_inter`, the escape code, the source formats and the order of the size refusals
  - an independent baseline H.263 decoder (picture header, COD/MCBPC/CBPY/MVD/TCOEF with the escape, the median vector predictor with the picture-edge rules and the -32..31 wrap, the H.263 dequantizer, half-pel bilinear prediction with the chroma vector rounding, a floating-point IDCT) that reads back the picture types, temporal references, formats and quantizers, reconstructs every picture above a PSNR floor, and finds skipped macroblocks, intra macroblocks in P pictures from long motion, clamped intra DCs, the 0xff DC code, levels clipped to 127 and the qscale-3 I pictures of the rate control
  - temporal references at other rates, encoder refusals, the option parser's selection, parsing, statuses, refusals and the open-check order, and the pixel-format choice
- `tests/unit/mov-variant.test.ts`: the `h263`/`s263` sample entries with `d263`, `fiel` and `pasp` restated byte by byte
- `tests/differential/h263-video-encoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg (22 of the raw outputs also decoded by Native and compared as framemd5):
  - 18 lavfi source commands (six sources over the five sizes, fixed quantizer, rate control, GOP)
  - 23 moving rawvideo fixtures: mandelbrot, life, testsrc2, cellauto, scrolling crops (vectors beyond the H.263 range), noise at quantizer 1, a moving box, flat 0/2/128/253/255 blocks (the DC clamp and the 0xff code), at all five sizes, with gop 0/1, quantizers 1 to 31 and several bit rates
  - 20 raw h263/MOV/3GP/3G2 commands (defaults, forced formats, bitexact, `-aspect`, lavfi `sar=`, NTSC rates)
  - 41 option commands: GOP, bit rates, quantizer spellings, negative `-q:v`, the no-op `+aic`/`+global_header`/threads, bitexact flags, `-cpuflags 0`, aspect ratios, frame rates up to 90000/1001, frame limits
  - 9 `-flags +qscale` commands without a usable `-q:v` (none, negative, with `-b:v`, `-qmin`, raw h263, 3GP and MOV)
  - 10 rawvideo conversion and scaling commands
  - 29 Native failure statuses (sizes, B-frames, qpel, OBMC with mbd, interlacing, closed GOP, low delay, qmin/qmax, their order, the mp4/ipod/psp tag failure and the raw muxers' codec checks), 21 refusals and the linux-x64 profile
  - the Node CLI launcher (4 commands and a picture-size failure)
