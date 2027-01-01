# Native AAC-LC encoder

`aac` is FFmpeg's native AAC encoder, ported from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`): `libavcodec/aacenc.c` with the default `twoloop` coder (`aaccoder.c`, `aaccoder_twoloop.h`, `aaccoder_trellis.h`), the 3GPP psychoacoustic model and LAME block switching (`aacpsy.c`, `psymodel.c`), TNS (`aacenc_tns.c` with the binary64 LPC of `lpc.c`), intensity stereo (`aacenc_is.c`), mid/side and PNS. Provenance is in `packages/avcodec/NOTICE-AAC-ENCODER`; the code lives in `packages/avcodec/src/aacenc/`, the ADTS muxer in `packages/containers/src/adts.ts` (`NOTICE-ADTS`), and the CLI job in `packages/avformat/src/aac-encode.ts`.

## Scope

| Area | Supported | Refused |
|---|---|---|
| Profile | `aac_low` (default), `mpeg2_aac_low` (turns PNS off, as Native) | `aac_main`, `aac_ltp` and the other profile names fail with `Profile not supported!` (exit 234, as Native) |
| Layouts | mono, stereo (channel configuration 1 and 2) | every other layout (Native would need a PCE); `-aac_pce 1` |
| Sample rates | the 13 MPEG-4 rates of `ff_mpeg4audio_sample_rates` | other input rates (Native resamples; resampling is not implemented here) |
| Coder | `-aac_coder twoloop`/`0` | `fast`/`1` (Native encodes; not ported), invalid values fail like Native (`anmr`: exit 234, `2`: exit 222) |
| Options | `-b:a`, `-q:a`, `-aac_ms` (auto/0/1), `-aac_is`, `-aac_pns`, `-aac_tns`, `-bitexact`, `-flags +bitexact` | filters, time options, `-ar`/`-ac` |

Option values are parsed like Native. `-b:a` and the `aac_*` options go through the fftools codec-option dictionary (a repeated key replaces the earlier value, later matching specifiers win) and are parsed only in their final form: `b` and `aac_coder` with `set_string_number` (unit constants, then `av_expr_parse_and_eval` with `av_strtod` literals such as `1e5` and `64Ki`, and `default`/`max`/`min`/`none`/`all`; a parse failure or NaN exits 234, a value out of range exits 222); the booleans with `set_string_bool` (case-sensitive `auto`, the case-insensitive `true,y,yes,enable,enabled,on` and `false,n,no,disable,disabled,off` lists, then `strtol`; every failure exits 234). `-q:a` uses fftools `parse_number` (`Expected number for q:a but found: ...`, exit 234). A bare `-b` is stored by fftools as `b:v`, so, as in Native, it only prints `Please use -b:a or -b:v, -b is ambiguous` and the AAC stream keeps its default bit rate. A `-q:a` whose `FF_QP2LAMBDA * q` does not fit an int is refused (that conversion is target-specific in Native).
| Muxer | ADTS (`-f adts`, `.aac`, `.adts`) | mp4/mov/ipod (`.m4a`) and matroska fail with an explicit "not implemented" error before the output is opened |
| Input | PCM containers of the container registry: `pcm_u8`, `s16`, `s24`, `s32`, `f32`, `f64`, A-law/µ-law | compressed inputs, headerless raw PCM |

The encoder API (`AacEncoder` in `@edge-ffmpeg/avcodec`) takes planar binary32 frames of exactly 1024 samples (the last may be shorter; as in libavcodec `encode.c`, any frame after a short one is rejected with `frame_size (1024) was not respected for a non-last frame`) and returns packets whose `pts` includes the 1024-sample `initial_padding`, with the `AudioSpecificConfig` in `extradata` (including the explicit SBR-absent sync extension Native writes). Unless `bitexact`, packet 1 (and every 256th encode call afterwards, following `avctx->frame_num`) carries the `Lavc63.1.102` fill element like Native.

## Numerics

Everything is binary32 as in C, with these reference-build specifics reproduced exactly:

- **MDCT**: `ff_tx_mdct_fwd_float_c` over `ff_tx_fft_sr_ns_float_neon` (the arm64 reference selects the NEON split-radix FFT for both 512- and 64-point sub-transforms). The NEON routine is emulated instruction by instruction on a 32×4 register file so lane order and the fused `fmla`/`fmls` roundings match; `tests/unit/aac-encoder.test.ts` checks it against the MDCT definition.
- **Contraction**: the C expressions `a*b + c` the reference compiles to `fmadd`/`fmsub` are fused (`fma32`/`fma64`, single rounding), including `find_min_book`, the rate-distortion accumulations, the psy model, TNS filtering and the Schur recursion. Loops the compiler vectorised keep separate multiply and ordered add (the zero/noise/stereo band energy, the `find_form_factor` variance and the odd-lag autocorrelation tail); their scalar remainders are fused.
- **libm**: the darwin-arm64 `expf`, `exp2f`, `logf`, `powf`, `atanf` and binary64 `cos` are not correctly rounded, so `src/aacenc/libm.ts` replicates their instruction sequences over constants captured by `tools/codecs/aac-encoder/generate-tables.mjs`. `log2f`, `sqrtf` and `cbrtf` (on the integer arguments used) agree with the JavaScript functions rounded to binary32.
- **Tables**: the window, power and transform tables are computed at init with libm upstream; they are captured from the reference build into `src/aacenc/tables.ts` (regenerate or check with `node tools/codecs/aac-encoder/generate-tables.mjs [--check]`).
- **Sample conversion**: packed input converts to fltp with the swresample formulas (`s16*(1/32768)`, `(float)s32*2^-31`, `(u8-128)/128`, `(float)double`).

The psy model's one-time initialisation uses binary64 `pow`/`exp`/`exp2` through JavaScript; those results are rounded to binary32 before use and matched the reference on every configuration tested.

## Verification

`tests/differential/aac-encoder.test.ts` compares the ADTS output byte for byte with the pinned reference `ffmpeg -i in.wav -c:a aac out.adts` over 20 CLI jobs (44.1/48 kHz, mono/stereo, default/64k/96k/128k/192k, `-q:a`, the stereo/PNS/TNS options, `mpeg2_aac_low`, `-bitexact`, `-f adts`), the library API path, every PCM input sample format, the option grammars (`-b:a`/`-q:a`/`aac_*` values, a bare `-b`, repeated keys), and Native's failure statuses (222/234) before the output is opened. During development the encoder was also checked packet by packet against the reference `libavcodec` on all 13 sample rates, 24–320 kb/s and `-q:a` 1–5.

## Not implemented

- mp4/mov/ipod and matroska muxing of encoded AAC (the muxers here do not write an encoder-generated `esds`/`CodecPrivate`, edit list and encoder tags byte-exactly yet).
- The `fast` coder, PCE layouts (including 5.1), resampling, filters and time options on this path.
