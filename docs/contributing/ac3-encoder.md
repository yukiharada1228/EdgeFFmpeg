# AC-3 encoders (ac3 and ac3_fixed)

This item ports the two AC-3 encoders of the pinned FFmpeg 9.0.2 tree: `ac3` (`ff_ac3_encoder`, float, `fltp` input; `encoder.ac3`) and `ac3_fixed` (`ff_ac3_fixed_encoder`, fixed point, `s32p` input; `encoder.ac3_fixed`). WAV input encodes to the raw `ac3` muxer, Matroska (`A_AC3`), MP4/MOV/M4A (`ac-3` with `dac3`) and MPEG-TS byte-exact with the pinned arm64 Native reference at its default cpuflags.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/ac3/encoder.ts` | `ac3enc.c` + `ac3enc_template.c` + `ac3enc_float.c`/`ac3enc_fixed.c`: option validation and planning, bandwidth and coupling setup, coupling strategy, channel coupling (coordinates, exponents, mantissas), rematrixing strategy and rematrixing, exponent extraction/strategy/coding/grouping, CBR bit allocation, mantissa quantization, bitstream and CRC output, and the NEON `ac3dsp` routines. |
| `packages/avcodec/src/ac3/mdct-forward.ts` | The forward MDCT of length 256: `ff_tx_mdct_fwd_float_c` as compiled around the existing NEON FFT emulation (`tx.ts`, now with the scatter map), and `ff_tx_mdct_fwd_int32_c` around `ff_tx_fft128_ns_int32_c` and the int32 split-radix codelets. |
| `packages/avformat/src/ac3-encode.ts` | The encoding route: option parsing (`av_opt_set` semantics), WAV input and its sample format conversion, the 1536-sample framing with `initial_padding`, the bit-allocation pre-pass, and the raw/Matroska/MOV-family/MPEG-TS writers. Routed from `packages/avformat/src/index.ts` right after the ALAC route. |
| `packages/containers/src/mp4/mov-variant.ts` | `ac-3` sample entries (`mov_write_audio_tag`, `mov_write_wave_tag`, `mov_write_ac3_tag`) and the MP4 `dby1` brand. |
| `packages/avformat/src/mpegts-mux.ts` | AC-3 streams: stream type 0x81, the `AC-3` registration descriptor, PES stream id `private_stream_1`, 1536-sample frames for the PCR period. |
| `tools/differential-runner/ac3-tx/fwddump.c` | Oracle linking the reference `libavutil.a`: the forward MDCT tables and outputs for both profiles, and (with `TXDEBUG=1`) the selected transform tree. Built by `build-oracle.mjs ac3-forward-mdct`. |

## Arithmetic profile

Native arm64 at default cpuflags decides the output bits in these places; each is reproduced literally:

- **Forward MDCT (float).** `av_tx_init(AV_TX_FLOAT_MDCT, forward, 256, -2/512)` selects `mdct_fwd_float_c` around `fft_sr_ns_float_neon` of length 128 (read from the `av_tx` trace). The reference object code contracts each `CMUL` of the pre- and post-rotation into `fnmul`+`fmadd` / `fmul`+`fmadd`: `re = fma(a.re, b.re, -round(a.im*b.im))`, `im = fma(a.re, b.im, round(a.im*b.re))`. The sub-FFT map is `ff_tx_gen_split_radix_parity_revtab(len, inv=0, scatter, 8, 0)`; the FFT is the instruction-level NEON emulation of the decoder port. The twiddles are `(float)(cos(alpha)/16)` with theta = 128 + 1/8.
- **Forward MDCT (int32).** `mdct_fwd_int32_c` around `fft128_ns_int32_c` (the PFA codelet is listed but refuses power-of-two lengths). `FOLD` is `((int32_t)(x + (unsigned)y + 32)) >> 6`, `CMUL` rounds the exact 64-bit sum with `+ 0x40000000 >> 31`, butterflies wrap modulo 2^32, and the tables are `av_clip64(llrintf(cos * 2^31))` (the double product rounded to binary32 first). JavaScript computes the 64-bit products exactly through a 16-bit split (`mulAdd31`).
- **Windowing.** Float: `vector_fmul`/`vector_fmul_reverse` (one rounded product each, NEON and C agree). Fixed: `fixed_dsp` with the window `lrintf(kbd * 2^22)`.
- **`ac3dsp` NEON.** `ff_ac3_extract_exponents_neon` is `clz(|c|) - 8`; `ff_float_to_fixed24_neon` is `fcvtzs #24` (truncation, unlike the C `lrintf`); `ff_ac3_sum_square_butterfly_float_neon` accumulates four fused (`fmla`) lanes of `a²`, `b²`, `(a+b)²`, `(a-b)²` and reduces them with `faddp`, reading whole groups of four past an uneven band end (bands of 12 + 3k coefficients when the bandwidth code is odd); the int32 version reads pairs (exact 64-bit sums, combined through BigInt at the end).
- **Coupling energy (float).** `MAC_COEF` compiles to `fmul.4s` products added sequentially for every band (band sizes are multiples of 12, so the fused scalar tail never runs); the coordinate difference uses `fabd` and sequential adds; `calc_cpl_coord` is `0.125f * sqrtf(e_ch / e_cpl)` capped at `COEF_MAX` in double.
- **Sample conversion.** `s16`/`s24`/`s32`/`u8` to `fltp` and `s32p` are exact widenings (`s32` to float rounds the integer once); `flt` to `s32p` is `av_clipl_int32(llrintf(x * 2^31))` and `dbl` to `s32p` `llrint`, both C in swresample on arm64 (only float-to-s16 has NEON); `dbl` to `fltp` is a binary32 narrowing.

The fixed encoder is pure integer arithmetic, so its output does not depend on the host. The float encoder is refused outside the `darwin-arm64` numeric profile.

## Behaviour ported

- `validate_options`: the nearest AC-3 table bit rate (the lower on a tie; `b` 0 selects 96/192/320/384/448 kb/s for 1–5 full-bandwidth channels), the frame size code, `set_channel_info` for the 16 accepted layouts (mono, stereo, 2.1 as stereo+LFE and as 2/1, 3.0, 2/1, quad and 2/2, 4.0, 5.0 and 5.0(side), their LFE variants, 5.1 and 5.1(side)) with `ac3_enc_channel_map`.
- `set_bandwidth`: `ac3_bandwidth_tab`, `ac3_coupling_start_tab` (coupling disabled in auto mode when the table says -1, forced to band 15 when `channel_coupling 1`), the coupling band structure, the LFE's 7 coefficients.
- Every frame: coupling channel and coordinates with the reuse decisions, rematrixing flags, the exponent strategy (SAD against the previous block, `exp_strategy_reuse_tab`), exponent coding and grouping, `count_frame_bits`, the `cbr_bit_allocation` SNR search with the swapped bap buffers and the 1023 shortcut, quantization with the grouped mantissas, the header (bsid 8, `cmixlev`, `surmixlev`, `dsurmod`, `dialnorm`, copyright 0, original 1), audio blocks and `output_frame_end` (crc1 through `crc_inv`, crc2 and the crcrsv flip when crc2 equals the syncword).
- 44.1 kHz: `ac3_adjust_frame_size` alternates `frame_size_min` and `+ 2` bytes.
- Framing (`encode.c`): 1536-sample frames, the short last frame silence-padded, `pts = frame pts - 256`, durations 1536 except the padded last frame `min(n + 256, 1536)` whose remainder is the skip-samples discard (Matroska `DiscardPadding`).
- Options, parsed like `av_opt_set` when the encoder opens (EINVAL exits 234, ERANGE 222, before any output): `-b:a`/`-ab`/`-b:a:0`/`-b:0` (INT64), `dialnorm` (-31..-1, `llrint`), `dsur_mode` (`notindicated`/`on`/`off`), `center_mixlev` and `surround_mixlev` (FLOAT, `validate_mix_level` with the 0.01 threshold and Native's warning for an unlisted level), `stereo_rematrixing` (`set_string_bool`), `channel_coupling` (`auto`), `cpl_start_band` (`auto`, 0..15), each with the `:a`, `:a:0` or `:0` stream specifier.
- Default codec: without `-c:a`, a WAV input written to `.ac3`/`-f ac3` or `.mka`/`.mkv`/`-f matroska` encodes with `ac3`, the muxers' default audio codec in the pinned build.

## Outputs

| Output | Notes |
|---|---|
| raw `ac3` (`.ac3`, `-f ac3`) | Frames back to back (`ff_raw_write_packet`). |
| Matroska (`.mka`, `.mkv`, `-f matroska`) | `A_AC3`, no CodecPrivate, BitDepth 32, `CodecDelay` from the 256-sample `initial_padding` (the muxer's `ts_offset`), `DiscardPadding` on the padded last block; requires `-bitexact` (random UIDs otherwise). |
| MP4 / M4A (`.mp4`, `.m4a`, `-f mp4`, `-f ipod`) | `ac-3` v0 entry with `dac3` (from the first packet: fscod, bsid, bsmod, acmod, lfeon, bit rate code) and, for MP4, `btrt`; the `dby1` brand; the edit list skips the 256 priming samples. |
| MOV (`.mov`, `-f mov`) | SoundDescription v1 with `wave` (`frma`, `dac3`) and `chan`; mono and stereo only (more channels need SoundDescription v2). |
| MPEG-TS (`.ts`, `.m2t`, `.mts`, `-f mpegts`) | Stream type 0x81 with the `AC-3` registration descriptor, PES stream id 0xbd, timestamps rescaled to 1/90000 and shifted non-negative. |
| MPEG program streams (`.mpg`, `.vob`, `.dvd`, `-f mpeg/vob/dvd/svcd/vcd`, with `-c:a ac3`/`ac3_fixed`) | private_stream_1 sub-stream 0x80 with the frame count and first access unit pointer; the mux rate follows the encoder bit rate. See [MPEG program stream muxers](mpegps-muxer.md). |

## Refused before any output

E-AC-3 encoding (`-c:a eac3`) shares this route and the `Ac3Encoder` class; see [E-AC-3 encoder](eac3-encoder.md).

Non-WAV input (raw PCM, decoded streams), WAV codecs other than `pcm_u8/s16le/s24le/s32le/f32le/f64le`, more than two channels without a WAVE_FORMAT_EXTENSIBLE mask, masks outside the encoders' layout list (Native remixes), sample rates other than 48/44.1/32 kHz (Native resamples), the xbsi/metadata options (`mixing_level`, `room_type`, `copyright`, `original`, `dmix_mode`, the Lt/Rt and Lo/Ro levels, `dsurex_mode`, `dheadphone_mode`, `ad_conv_type`, `per_frame_metadata`), `cutoff`, `audio_service_type`, `-ar`/`-ac`/`-sample_fmt`, filters, time selection, `-frames`, plain `-b`, M2TS, MOV with more than two channels, Matroska without `-bitexact`, WAV metadata without `-map_metadata -1` (except raw output), other muxers (AVI, WAV, ...), and the float encoder outside `darwin-arm64`.

A bit rate too low for the layout makes `ff_ac3_encode_frame` fail ("Bit allocation failed. Try increasing the bitrate.", exit 234). Native writes the frames before the failure; the port runs a first encoding pass whenever `ac3BitAllocationMayFail` cannot rule the failure out (an upper bound of the header, side information and worst exponent run split against the smallest frame; it is false for every default bit rate) and exits 234 without creating the output.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`, ffmpeg sha256 prefix `1b86106f46cf`), default cpuflags. No workerd, Linux or production evidence.

- `tests/differential/ac3-encoder.test.ts`
  - Forward MDCT oracle (`fwddump.c` against the reference `libavutil.a`): the transform trees Native selects, the twiddle tables and map, and 400 random blocks per profile bit for bit.
  - Raw AC-3 for both encoders × all 16 layouts × 48/44.1/32 kHz × the default and all 19 bit rates: 1780 byte-exact files and 140 bit-allocation failures where Native fails too (port: exit 234, no output).
  - Every bit rate, off-table rates (1, 100k, 700k, 1000000) and `b 0` for stereo 44.1 kHz, 5.1 48 kHz and mono 32 kHz: 134 files, 10 failures.
  - Options on five layout/rate/bit-rate combinations: rematrixing, coupling forced/off/auto, every `cpl_start_band` with forced coupling, `dialnorm`, `dsur_mode`, both mix levels including invalid ones and expressions: 205 files, plus the mix level warnings.
  - All six WAV sample formats × mono/stereo/5.1(side) × both encoders: 36 files.
  - 13 frame-boundary lengths (1 to 20000 samples) × stereo 48 kHz, 5.1 44.1 kHz and mono 32 kHz × raw, Matroska (`-bitexact`, `-fflags +bitexact`), MP4 (with and without `-bitexact`), MOV (mono/stereo), M4A and MPEG-TS: 325 files; the default codec and `-f` spellings: 9 files; a 300-frame 44.1 kHz stream as raw (both encoders), MP4 and MPEG-TS.
  - 13 option errors with Native's exit status and message, 21 explicit refusals without output, a mid-stream bit allocation failure, the Node launcher (`tools/cli/run.mjs`) for raw, Matroska and MPEG-TS, and the codec API on planar frames.
- `tests/unit/ac3-encoder.test.ts`: `mulAdd31` against BigInt, `ff_sqrt` against `floor(sqrt)`, both forward MDCTs against the MDCT definition in double, bit rate/frame size planning against an independent table restatement, the 44.1 kHz frame size average, frames decoded by the independent decoder port (valid CRCs, no concealment, >20 dB reconstruction), the bit allocation bound against actual failures, the sample conversions, option parsing and routing, the MPEG-TS PMT/PES bytes, and six recorded Native output digests through the backend.
