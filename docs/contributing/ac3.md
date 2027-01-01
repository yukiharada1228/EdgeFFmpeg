# AC-3 decoder, raw AC-3 demuxer and muxer

This item ports the float AC-3 decoder (`decoder.ac3`, `codec.ac3`), the raw AC-3 demuxer (`demuxer.ac3`) and the raw ac3 muxer for stream copy (`muxer.ac3`) from the pinned FFmpeg 9.0.2 tree. Decoded output is byte-exact with the pinned arm64 Native reference at its **default** cpuflags for `-i in.ac3 -f s16le|f32le out`, `-i in.ac3 out.wav` (pcm_s16le) and `-c:a pcm_f32le out.wav`; `-c:a copy` into the raw `ac3` muxer reproduces Native's parser packets byte for byte.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/ac3/decoder.ts` | `ac3dec.c`/`ac3dec_float.c`: header/BSI state, audio blocks, exponents, coupling (band structure, coordinates, phase flags), rematrixing, mantissa ungrouping and dither, dynamic range, block switching and the delay upmix, `fmtconvert.c` scaling, `kbdwin.c` + `av_bessel_i0`, NEON `vector_fmul_window`, error concealment. |
| `packages/avcodec/src/ac3/bitalloc.ts` | `ff_ac3_bit_alloc_calc_psd`/`_mask` (`ac3.c`) and `ac3_bit_alloc_calc_bap_c` (`ac3dsp.c`), with the `int16_t` storage of psd, band psd, excitation and mask. |
| `packages/avcodec/src/ac3/tx.ts` | The inverse MDCT of lengths 256 and 128: `ff_tx_mdct_inv_float_c` as compiled, around an instruction-level emulation of `ff_tx_fft_sr_ns_float_neon` (lengths 128 and 64), the split-radix parity permutation and the cosine tables. |
| `packages/avcodec/src/ac3/header.ts`, `parser.ts`, `bits.ts`, `lfg.ts`, `tables.ts` | `ac3_parser.c`, `aac_ac3_parser.c` + `parser.c` (`ff_combine_frame`), the checked `get_bits.h` reader, `lfg.c` + `md5.c`, and the tables. |
| `packages/containers/src/ac3.ts` | `ac3_eac3_probe`, the probe-size retry rule, 1024-byte raw reads through the parser, and the raw ac3 muxer. |
| `packages/swresample/src/neon-convert.ts` | The default arm64 fltp to s16 conversion (`audio_convert_neon.S`). |
| `packages/avformat/src/ac3-decode.ts` | Option planning and refusals, two-pass decode (exact sample count before any output), WAV/raw muxing and stream copy. Routed from `packages/avformat/src/index.ts`. |

## Arithmetic profile

Native arm64 at default cpuflags runs NEON code in four places that decide the output bits. Each is reproduced literally:

- **FFT.** `av_tx_init(AV_TX_FLOAT_MDCT, inverse, 256/128)` selects `mdct_inv_float_c` over `fft_sr_ns_float_neon` (verified with the `av_tx` trace log). `NeonFft` emulates every instruction of the asm paths that lengths 64 and 128 take (label 32, label 64 with its custom deinterleave for 64, label 128 with the general deinterleave loop) on a 32-register file of binary32 lanes. `fmla`/`fmls` are exact fused multiply-adds (`fmaf`: the binary64 sum of the exact binary32 product, with the double-rounding midpoint resolved by the TwoSum error).
- **MDCT pre/post rotation.** The object code of `ff_tx_mdct_inv_float_c` contracts each `CMUL` into `fnmul`+`fmadd` and `fmul`+`fmadd`: `re = fma(a.re, b.re, -round(a.im*b.im))`, `im = fma(a.re, b.im, round(a.im*b.re))`.
- **Windowing.** `ff_vector_fmul_window_neon`: `dst[i] = fma(-s1, wi, round(s0*wj))`, `dst[j] = fma(s1, wj, round(s0*wi))`.
- **s16 conversion.** `swri_audio_convert` sends the first `len & ~15` samples to NEON: one channel uses `conv_flt_to_s16_neon` (`fcvtzs #31`, then `sqrshrn #16`, i.e. round half up with saturation); two or more channels use `conv_fltp_to_s16_2ch/nch_neon` (`fcvtzs #31`, then the high halfword, i.e. floor). The remainder uses `av_clip_int16(lrintf(x*32768))`. AC-3 frames are always 1536 samples, so the NEON path covers whole frames.

`int32_to_float_fmul_scalar` (NEON `scvtf`+`fmul`) equals the C expression. `av_bessel_i0`'s polynomials are unfused in the reference object code, and the KBD `scale` accumulation fuses only with factors 1 and 2 (exact).

`tools/differential-runner/ac3-tx/txdump.c` links the reference `libavutil.a` to dump the cosine tables, the MDCT twiddles and permutation, and MDCT outputs for arbitrary inputs with and without `av_force_cpu_flags(0)`. The port matched the tables exactly and 400 random transforms per length bit for bit (build: `cc -O1 -I.build/reference -I.build/reference/src -Iupstream/ffmpeg tools/differential-runner/ac3-tx/txdump.c .build/reference/libavcodec/libavcodec.a .build/reference/libavutil/libavutil.a -lm -lpthread`).

The `-cpuflags 0` profile differs (C FFT codelets and C float_dsp, each with its own compiler contractions, and `lrintf` conversion). It is refused for decoding (`-cpuflags` is accepted for stream copy only).

## Decoder behaviour ported

- Frame header and BSI for bsid 0 to 10, including the alternate bitstream syntax of bsid 6 (`xbsi1`/`xbsi2`) and the reduced sample rates of bsid 9 and 10 (`sr_shift` in the rate and bit-allocation decays).
- Every acmod (dual mono, 1/0 to 3/2) with or without LFE; the output layout and channel order come from `ff_ac3_channel_layout_tab` and `ff_ac3_dec_channel_map`.
- Block switching with the 128-point transform pair, including a Native quirk: the first block whose channels use different transforms calls `ac3_upmix_delay` (the decoder starts with `downmixed = 1`), which copies channel 0's delay into channel 1 for stereo/dual mono and zeroes or moves delays for the other modes even when nothing was downmixed.
- Coupling, phase flags, rematrixing band counts, exponent strategies and reuse, delta bit allocation (new/reuse/none and the 50-band refusal), the skip field, zero-bit dither through `av_lfg` (MD5-seeded) and its removal for coupled channels without dither.
- Dynamic range words applied through `powf(range, drc_scale)` for `drc_scale` 1 (identity) and 0 (unity gain). The read order for dual mono (`dynrng` into slot 1 first) follows `decode_audio_block`.
- Error concealment: header errors, an incomplete frame or a block error mark the frame and copy the previous block forward; a packet with more than 16 trailing bytes that do not parse as a header returns the header error, so Native drops that frame's audio. The initial `AVCodecContext.sample_rate` comes from the parser's CRC-checked header, as Native's stream parameters do.

## Demuxer and muxer

- Detection: an undeclared input that begins with `0B 77` or `77 0B` is probed with `ac3_eac3_probe` over 2048, 4096, ... bytes until the score exceeds `AVPROBE_SCORE_RETRY` (25), or with any positive score once the input or the 1 MiB cap is reached. When any counted frame is E-AC-3 (bsid above 10) the probe selects the eac3 demuxer instead (see [eac3.md](eac3.md)). `-f ac3` selects this demuxer explicitly; `-f eac3` selects the eac3 demuxer and decoder, which also decode AC-3 frames.
- Packets: 1024-byte reads through a literal port of `ff_aac_ac3_parse`/`ac3_sync`/`ff_combine_frame`, so bytes before the first syncword form their own packet, bytes between frames stay with the preceding packet, and a truncated final frame is flushed as the last packet.
- `-c:a copy` (or `-c copy`) into `-f ac3` or a `.ac3` output writes the packets back to back (`ff_raw_write_packet`).

## Outputs and the WAV fact chunk

`s16le` (`pcm_s16le`), `f32le` (`pcm_f32le`), `wav` (`pcm_s16le` by default, or `pcm_f32le`) and `framemd5` (`pcm_s16le`, added with the E-AC-3 item; each row's pts is its frame's packet pts from the model below, rescaled to 1/rate with round-to-nearest) use the existing raw PCM, WAV and frame-hash muxers with the Native metadata profile (the `ISFT` tag unless `-bitexact`). For pcm_f32le WAV the fact count is what `wavenc.c` derives from packet timestamps: raw AC-3 packets advance by `floor(1536*90000/rate)` ticks of 1/90000, each decoded frame's pts is rescaled to 1/rate with round-to-nearest (`av_rescale_delta` takes its simple-round branch because 1/90000 is finer than 1/rate), and the fact count is `maxpts - minpts + last_duration`. At 44.1 kHz this is shorter than the sample count (for example 58355 for 58368 samples); `muxWav` gained an optional `factSamples` for it.

That fixed tick holds only for packets the AC-3 parser times. `ff_aac_ac3_parse` sets the sample rate and `s1->duration` only when `avpriv_ac3_parse_header` and the CRC succeed on its got_frame packet, which never happens for byte-swapped (`77 0B`) frames, and `s1->duration` is never reset afterwards. Packets before the first parser-timed one get `compute_frame_duration`'s exact `1536/rate` duration instead, and `compute_pkt_fields` advances `cur_dts` with `av_add_stable(1/90000, pts, 1536/rate, 1)` from `RELATIVE_TS_BASE`, so their pts carry the fraction (0, 3134, 6268, 9402, 12537, ... at 44.1 kHz). Until some sample rate is known (set by the parser, or by `avformat_find_stream_info` decoding the packets of the first 1024-byte read that yields any), packets are untimed and `update_initial_durations` later backfills them one floor tick apart; so the number of packets in that first read matters (`readRawAc3Packets` reports read boundaries through `onReadEnd`). `rawAc3PacketPts` in `packages/avformat/src/ac3-decode.ts` ports this with the exact 64-bit `av_rescale_rnd` arithmetic on the relative timestamps; a fully swapped 44.1 kHz stream therefore gets the exact sample count as its fact value (883200 for 575 frames rather than 881981), as do the reduced bsid 9/10 rates such as 22050 and 11025 Hz. A pcm_f32le WAV whose first read has no decodable packet and no parser-timed packet, or whose parser rate differs from the decoder rate, is refused before output. At 48 and 32 kHz the two models agree.

## Refused before any output

E-AC-3 frames under this demuxer (`-f ac3` on E-AC-3 data, a parser packet or a dependent frame; Native switches the codec to eac3), the `ac3_fixed` decoder and the `eac3` decoder on an ac3 demuxer stream, re-encoding AC-3 input with the `ac3`/`ac3_fixed`/`eac3` encoders (including a `.ac3` output without `-c:a copy`; an explicit `-c:a ac3`/`ac3_fixed` reaches the encoding route of [ac3-encoder.md](ac3-encoder.md), which takes WAV input only), stream copy into any muxer but `ac3` (the `eac3` muxer takes only eac3 streams, as in Native), `-cpuflags` with decoding, `-ac`/`-ar` (swresample rematrix with the AVDownmixInfo `clev`/`slev` and resampling are not ported), `-an`, filters, seeks, frame limits, other output options, `drc_scale` other than 0 or 1, and channel layout or sample rate changes mid-stream. The decoder options `downmix`, `target_level`, `heavy_compr`, `cons_noisegen` and the `dmix_mode` exports are rejected by the CLI parser. Native accepts several of these (it decodes E-AC-3 through the eac3 decoder even under `-f ac3`).

## Not routed

The task also asked for AC-3 from the Matroska, MPEG-TS and MP4 demuxers. This tree has no Matroska or MPEG-TS demuxer; such inputs are refused as an unsupported container. MP4 AC-3 is also refused: a Native-encoded MP4 carries the encoder's 256-sample `initial_padding` as an edit list, and Native trims it (and the end) through skip samples, while `openMp4` implements trimming edits only for AAC. Copy-made MP4/MKA/TS files decode to the same samples as the raw stream in Native, so a later demuxer only needs to deliver the frames and the timestamp model above.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`, ffmpeg sha256 prefix `1b86106f46cf`), default cpuflags:

- `tests/differential/ac3.test.ts`
  - 20 Native-encoded streams (mono, stereo at 48/44.1/32 kHz, 3.0, 2.1, 4.0, quad, 5.0, 5.1 at 192/448/640 kbps, 3.1, 4.1, 2.1 at 32 kHz, forced coupling for stereo and 5.1, rematrixing off, the bsid 6 alternate syntax, dialnorm/room type) x {f32le, s16le, bitexact WAV with `-f ac3`, pcm_f32le WAV with the Native ISFT tag}: 80 complete-file comparisons.
  - 10 synthesized streams (`tests/helpers/ac3-synth.ts`) for syntax the Native encoder never writes: mixed and all-channel block switching, delta bit allocation, dynamic range words, dual mono, skip fields, exponent reuse, dither off, coupling with phase flags, bsid 6/9/10 and 2.1/3.1/quad/5.1: f32le and s16le with `drc_scale` unset, 0 and 1.0 (40 comparisons; a few synthesized blocks exercise Native's concealment identically).
  - Parser framing: 5.1 copy, 300 bytes of leading junk, 16 and 40 trailing bytes, a truncated last frame and 9 junk bytes between frames, each for copy and s16le decode, plus autodetected copy into a `.ac3` output.
  - Packet timestamps in the pcm_f32le WAV fact count: byte-swapped 44.1 kHz streams whose first read holds 1, 2, 3 and 0 packets (192k stereo, 96k stereo, 64k mono, 640k 5.1), swapped 32 kHz, swapped and normal synthesized bsid 9 (22050 Hz) and bsid 10 (11025 Hz), normal-then-swapped and swapped-then-normal halves, and 300 junk bytes before a swapped stream, each as pcm_f32le WAV (default and `-bitexact -drc_scale 0`) and s16le: 36 comparisons.
  - The CLI launcher (`tools/cli/run.mjs`) for s16le, bitexact WAV of a synthesized DBA/5.1 stream and copy.
  - framemd5 listings of three encoder-made streams, a byte-swapped 44.1 kHz stream (fractional packet timestamps) and a synthesized DBA/5.1 stream, with and without `-f ac3 -bitexact` (10 comparisons).
  - Ten refusals (E-AC-3 copied into the ac3 muxer, undeclared and under `-f eac3`; E-AC-3 data under `-f ac3`; ac3_fixed, the ac3 and eac3 encoders, cpuflags, `-ac`, `drc_scale 0.5`, copy into WAV) with no output created. The E-AC-3 item replaced the two cases that decoded E-AC-3 (now supported) with the copy-into-ac3 refusals.
- `tests/unit/ac3.test.ts`: `fmaf` against the exact BigInt `fusedMultiplyAdd`; the MDCT against the direct half-IMDCT sum; the KBD window; the NEON conversion against a naive restatement; bit allocation against the naive A/52 restatement in the synthesizer over 6000 random cases; header parsing; the parser against a naive next-syncword splitter for 1-, 7-, 1024- and 5000-byte chunks; probe scores for byte-swapped, shifted, corrupted and E-AC-3 buffers; `av_lfg_init` against node's MD5; concealment, E-AC-3 refusal and the option planner; read boundaries of `readRawAc3Packets`, and `rawAc3PacketPts` on normal, byte-swapped and mixed 44.1 kHz streams against Native `ffprobe` packet pts and an independent restatement of `av_add_stable` through `av_rescale_rnd`'s 64-bit split.
