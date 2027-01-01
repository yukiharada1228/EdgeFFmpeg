# E-AC-3 decoder, raw E-AC-3 demuxer and muxer

This item extends the float AC-3 decoder ([ac3.md](ac3.md)) with the E-AC-3 paths of the pinned FFmpeg 9.0.2 `libavcodec/eac3dec.c` and `ac3dec.c` (`decoder.eac3`, `codec.eac3`), and adds the raw E-AC-3 demuxer (`demuxer.eac3`) and the raw eac3 muxer for stream copy (`muxer.eac3`). Decoded output is byte-exact with the pinned arm64 Native reference at its **default** cpuflags for `-i in.eac3 -f s16le|f32le|framemd5 out`, `-i in.eac3 out.wav` (pcm_s16le) and `-c:a pcm_f32le out.wav`; `-c:a copy` into a `.eac3`/`.ec3` output or `-f eac3` reproduces Native's parser packets byte for byte.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/ac3/decoder.ts` | `ff_eac3_parse_header` and the E-AC-3 branches of `ac3dec.c`: syntax flags, per-block coupling strategies, frame exponent strategies (AC-3 style or the `ff_eac3_frm_expstr` LUT), AHT channel selection, frame SNR offsets, transient pre-noise and block start information (skipped), spectral extension strategy and coordinates, E-AC-3 coupling (implied stereo membership, band-structure reuse, first coordinates and leak without flags), E-AC-3 fast gain and converter SNR fields, and the dependent-frame outcomes of `ac3_decode_frame`. The decoder takes E-AC-3 frames only with `{eac3: true}` (the eac3 demuxer); the raw ac3 demuxer still refuses them. |
| `packages/avcodec/src/ac3/eac3.ts` | `ff_eac3_decode_transform_coeffs_aht_ch` (VQ, GAQ with 1-bit and 3-in-5 gain codes, large-mantissa remapping, `idct6`) and `ff_eac3_apply_spectral_extension`. |
| `packages/avcodec/src/ac3/eac3-tables.ts` | `eac3_data.c`, transcribed mechanically (the unit test compares every table with the pinned source). |
| `packages/avcodec/src/ac3/header.ts` | `eac3_parse_header` of `ac3_parser.c`: the full E-AC-3 BSI (dependent channel map, mixing and informational metadata, converter fields, additional BSI and the Atmos `flag_ec3_extension_type_a`). |
| `packages/avcodec/src/ac3/parser.ts` | `ac3PacketTiming`: the sample rate and parser duration (`num_blocks * 256` of the packet's last frame) that `ff_aac_ac3_parse` exports. |
| `packages/containers/src/ac3.ts` | Unchanged probe/reader (it already reported `eac3`), now also the eac3 muxer. |
| `packages/avformat/src/ac3-decode.ts` | The `eac3` input mode of the planner and executor, framemd5 output, the eac3 muxer, and the timestamp models below. Routed from `packages/avformat/src/index.ts` for `-f eac3` and for undeclared inputs the probe classifies as E-AC-3. |

## Arithmetic

E-AC-3 reuses the AC-3 transform, windowing, scaling and s16 conversion profile unchanged (see [ac3.md](ac3.md)); E-AC-3 frames of 1, 2 or 3 blocks are multiples of 16 samples, so the NEON conversion still covers whole frames. The new float code is spectral extension, checked against the disassembly of `ac3dec_float.o` in the pinned build (everything is inlined into `ac3_decode_frame`):

- `spx_coordinates`: `ucvtf #5` for the blend (`bits/32`), `scvtf` of `spx_dst_end_freq`, `fdiv`, `fsub`, the clip as `fmaxnm`/`fminnm`, `fsqrt(3*nratio)` and `fsqrt(1-nratio)`, the coordinate as `ucvtf #23` (exact), and two `fmul`s. No contraction.
- Band energy: the squares are formed by NEON `fmul.4s` and added to the accumulator one lane at a time with scalar `fadd`, i.e. `accum = round(accum + round(c*c))` in bin order. A scalar `fmadd` tail exists but is unreachable because every band size is a multiple of 12 (and so of 4). Then `sqrtf(accum / (float)bandsize)`.
- Notch filter: plain `fmul`s.
- Noise blending: `nscale = round(round(noise_blend * rms) * 2^-31)` (the compiler folds the sign of `1/INT32_MIN` into a later `fsub`), then `coeff = round(round(coeff * sscale) - round(nscale' * (float)(int32_t)av_lfg_get()))`, which equals the C expression's two separately rounded statements.

AHT is integer arithmetic: the `idct6` products are `int64` with an arithmetic `>> 23` (exact in binary64 here, since the products stay below 2^53), the GAQ remaps are `int64` products with `>> 15`, and the results wrap as C `int`.

## Decoder behaviour ported

- Independent substream 0 frames of 1, 2, 3 or 6 blocks at 32/44.1/48 kHz, every acmod with or without LFE, and AC-3 frames under the eac3 decoder (the same code, as in Native).
- AHT in full-bandwidth, coupling and LFE channels (the coupling channel only with coupling in all six blocks and a single strategy), zero-hebap dithering through the shared `av_lfg` state, VQ for hebap 1-7, GAQ modes 0-3 including the out-of-range 3-in-5 group code clamp and its warning.
- Spectral extension with or without coupling (the coupling end follows the SPX start), per-channel attenuation codes, wrap notches, default and transmitted band structures, the rematrixing band reduction when SPX starts at or below bin 61.
- Concealment exactly as Native: a block that signals enhanced coupling fails with `AVERROR_PATCHWELCOME` inside `decode_audio_block`, so the rest of that frame repeats the previous block. A dependent frame with a different block count or sample rate is ignored ("Ignoring non-compatible dependent frame."), and when the rest of the packet is resubmitted it is skipped ("Ignoring dependent frame without independent frame."); `s->frame_type` keeps its last successfully parsed value, as in Native.

## Demuxer, muxer and timestamps

- Detection: the AC-3 probe already returned the codec of `ac3_eac3_probe`; an undeclared stream whose probe window contains an E-AC-3 frame now goes to the eac3 demuxer. One whose window holds only AC-3 frames goes to the ac3 demuxer, which refuses later E-AC-3 frames (Native switches the codec id when the parser meets them; not modeled). `-f eac3` selects the eac3 demuxer for any content, including plain AC-3.
- Packets: the AC-3 parser port frames E-AC-3 as `ff_aac_ac3_parse` does (dependent frames stay in their independent frame's packet; frames of other substreams fail `ac3_sync` and stay in the preceding packet).
- Copy: `-c:a copy` into `-f eac3`, `.eac3` or `.ec3` concatenates the packets. Like Native (`FF_OFMT_FLAG_ONLY_DEFAULT_CODECS`) the eac3 muxer refuses ac3 streams and the ac3 muxer refuses eac3 streams. Copy needs `AVCodecParameters.sample_rate`, set only by a packet the parser times or by `avformat_find_stream_info` decoding a frame; when neither happens (e.g. frames of independent substream 1 follow every substream 0 frame, so each packet's last frame fails the parser and the decoder fails every packet) Native's muxer fails with "sample rate not set" / "Could not write header" (exit 234). This port fails the same way (same exit status) before opening the output, where Native leaves an empty file; a stream whose first parser-timed packet and first decodable frame both start beyond its first MiB is refused rather than modeling the probesize limit.
- Timestamps (framemd5 rows and the pcm_f32le WAV fact count): the parser duration is the block count of each packet's **last** frame, so a packet ending in a 3-block dependent frame advances by 768 samples although it decodes to 1536 (Native's framemd5 shows the same overlap). Packets the parser never times have no timestamp under the eac3 demuxer (no `compute_frame_duration` fallback, unlike the ac3 demuxer), so a fully byte-swapped stream gets the CLI's generated timestamps: the running decoded sample count. Streams timed from their first packet use the parser model of [ac3.md](ac3.md) generalised to per-packet durations; streams with untimed packets before timed ones are refused for these two outputs, before the output (or its temporary file) is opened.

## Refused before any output

Dependent substreams that Native decodes (channel extensions such as 7.1, detected when a compatible dependent frame follows), reduced sample rates (fscod 3; Native returns `AVERROR_PATCHWELCOME` for every frame), the `ac3` decoder forced on an E-AC-3 stream and `-c:a eac3` under the ac3 demuxer, the `ac3`/`ac3_fixed`/`eac3` encoders, copy into a muxer of the other codec or any non-raw muxer, framemd5 with a codec other than pcm_s16le, `-cpuflags` with decoding, `-ac`/`-ar`, `drc_scale` other than 0 or 1, and the other AC-3 refusals. E-AC-3 inside MP4 (no AC-3 track support), Matroska (`A_EAC3` is refused) and MPEG-TS (the registration descriptor is refused) is not routed: those demuxers do not carry AC-3 either, so there is nothing already plumbed to extend.

## Fixtures and provenance

The pinned reference has the eac3 encoder, so `tests/differential/eac3.test.ts` generates encoder fixtures at test time with `-c:a eac3`. The encoder writes only independent 6-block frames without AHT or spectral extension; everything else comes from `tests/helpers/eac3-synth.ts`, a test-only writer restated from ATSC A/52 Annex E that emits random but valid syntax (and Native decides what it means). No third-party samples are committed.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`, ffmpeg sha256 prefix `1b86106f46cf`), default cpuflags:

- `tests/differential/eac3.test.ts`
  - 18 Native-encoded streams (mono, stereo at 48/44.1/32 kHz, 3.0, 2.1, quad, 5.0, 5.1 at 192/448/1024 kbps and 44.1 kHz, 3.1 at 32 kHz, 4.1, forced coupling for stereo and 5.1, rematrixing off, mixing metadata) x {f32le, s16le, bitexact WAV under `-f eac3`, pcm_f32le WAV, framemd5}: 90 complete-file comparisons.
  - 19 synthesized streams: AHT (mono, 5.1, stereo with coupling, dual mono, quad with the LUT exponent strategy, every GAQ mode), SPX (stereo, 5.1 with per-block coupling, mono, 3/1 with AHT), 1/2/3-block frames (with block start information, converter fields and metadata), a full-syntax 5.1 stream (block switching, dither flags, dynamic range, DBA, skip fields, fast gain codes, SNR strategy 2, transient pre-noise), LUT exponents with frame SNR offsets and the Atmos flag, default bit allocation, 44.1 and 32 kHz, enhanced-coupling concealment and ignored incompatible dependent frames x {f32le, s16le, `drc_scale 0`, bitexact framemd5}: 76 comparisons.
  - Framing: 5.1 copy, 300 bytes of leading junk, 16 and 40 trailing bytes, a truncated final frame, 9 junk bytes between frames, byte-swapped encoder and synthesized streams, AC-3-then-E-AC-3 under `-f eac3`, and AC-3 content under `-f eac3`, each for copy into `-f eac3`, s16le, pcm_f32le WAV and framemd5 (the leading-junk input for copy and s16le only): 38 comparisons, plus autodetected copy into `.eac3` and `.ec3`.
  - The CLI launcher (`tools/cli/run.mjs`) for s16le, bitexact WAV and framemd5 of a synthesized AHT/SPX stream, and copy.
  - Eighteen refusals (dependent 7.1 extension, reduced sample rate, eac3 encoder, copy into ac3 and of ac3 into eac3, `-f ac3` on E-AC-3, the ac3 decoder forced on E-AC-3, cpuflags, `-ac`, `drc_scale 0.5`, copy into WAV, framemd5 with pcm_f32le, E-AC-3 in MKV/TS/MP4, an undeclared AC-3-then-E-AC-3 stream, framemd5 and pcm_f32le WAV of the leading-junk stream that Native writes) with no output or temporary file created.
  - Copy of a stream whose substream 0 frames are each followed by an independent substream 1 frame: Native and this port both fail with exit 234 ("sample rate not set") for `.ec3` and `-f eac3`, and both fail to decode it.
- `tests/differential/ac3.test.ts` gained framemd5 comparisons for AC-3 (10) now that the shared route writes framemd5.
- `tests/unit/eac3.test.ts`: every `eac3_data.c` table against the pinned source; `idct6` against the floating-point 6-point inverse DCT; AHT channel decoding against a BigInt restatement of Annex E (VQ, GAQ gains, large mantissas, dither) over 400 random channels; spectral extension against a bin-by-bin binary32 restatement over 300 random configurations; E-AC-3 BSI fields, the dependent channel map, the Atmos flag and the parser duration; decoder outcomes for dependent, reduced-rate and ac3-demuxer cases; probe scores and the eac3 planner; parser-timed timestamps for 1- and 2-block frames and the refusal of the untimed model outside 1536-sample frames.
