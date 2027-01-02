# E-AC-3 encoder (eac3)

This item ports the E-AC-3 encoder of the pinned FFmpeg 9.0.2 tree, `eac3` (`ff_eac3_encoder`, float, `fltp` input; `encoder.eac3`, GitHub issue #39), onto the existing AC-3 encoder port. `libavcodec/eac3enc.c` is a thin layer over `ac3enc.c`: it sets `s->eac3`, supplies its own frame header writer and reuses the float encoder, so the port adds the `s->eac3` branches to the shared `Ac3Encoder`. WAV input encodes to the raw `eac3` muxer, Matroska (`A_EAC3`) and MP4 (`ec-3` with `dec3`) byte-exact with the pinned arm64 Native reference at its default cpuflags.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/ac3/encoder.ts` | `eac3enc.c` and the `s->eac3` branches of `ac3enc.c`, `ac3enc_template.c` and `ac3enc_float.c`: the E-AC-3 rate plan (`Ac3EncoderOptions.eac3`), 1/2/3/6 blocks per frame, the frame exponent strategy lookup, the implied first coupling coordinates and leak, the E-AC-3 frame bit counts, header, audio blocks and CRC. The AC-3 paths are unchanged (six blocks, bsid 8). |
| `packages/avformat/src/ac3-encode.ts` | The shared AC-3 encoding route: `-c:a eac3` (and the eac3 muxer's default codec), `256 * num_blocks` sample frames, the raw/Matroska writers, the MP4 sample grouping of `handle_eac3` and the `dec3` box (`eac3Dec3`). |
| `packages/containers/src/mp4/mov-variant.ts` | The `ec-3` sample entry (the AC-3 branches of `mov_write_audio_tag`) and the `dby1` brand. |

## Behaviour ported

- **Rate plan** (`validate_options`, `s->eac3`). Starting from six blocks, the encoder uses the most blocks per frame whose maximum rate `2048 * sample_rate / (256 * blocks) * 16` admits the bit rate (above 1024 kb/s at 48 kHz: three blocks, then two, then one). Outside `[min, max]` of the last block count tried, avcodec_open2 fails with `invalid bit rate. must be MIN to MAX for this sample rate` (EINVAL, exit 234); above every maximum the message quotes the one-block limits, below the six-block minimum the six-block ones. The bit rate is not rounded to the AC-3 table: words per frame are `(bit_rate / 16) * frame_samples / sample_rate`, lowered while `words * sample_rate / 1536 * 16` exceeds the bit rate (upstream writes `AC3_FRAME_SIZE` there for every block count), and the nearest AC-3 table rate (the lower on a tie) only selects the bandwidth and coupling start tables. `b` 0 selects 96/192/320/384/448 kb/s for 1–5 full-bandwidth channels.
- **Frame sizes.** `ac3_adjust_frame_size` runs for every E-AC-3 rate: frames alternate between `frame_size_min` and `+ 2` bytes so the running bit count tracks the bit rate (`samples_written` grows by `256 * num_blocks`).
- **Exponents.** `exp_strategy_reuse_tab[num_blks_code]`; with six blocks `ff_eac3_get_frame_exp_strategy` maps each channel's six strategies to its `ff_eac3_frm_expstr` index. Every run composition of six blocks is in that table and coupling is on in every block or none, so six-block frames always use the frame syntax (`expstre` 0), with the converter exponent strategies repeating the indices. Frames of fewer blocks write per-block strategies and the converter sync flag `!(frame_num % 6)`.
- **Frame bits.** `count_frame_bits_fixed` runs once at init, before any frame exponent strategy exists, so it counts the per-block exponent strategy fields (`2 * num_blocks` per channel) even when the frame syntax (5 bits) is written; the SNR search budget follows that literally. `count_frame_bits` adds the info metadata, the coupling strategy flags, the coupling exponent strategy, the coupling/rematrixing/bandwidth fields and the leak values, omitting the implied first coupling coordinates and leak (`ff_eac3_set_cpl_states`, value 2).
- **Bit allocation.** `db_per_bit_code` 2 (AC-3 uses 3); one coarse/fine SNR offset in the frame header; no block switch, dither, bit allocation, delta bit allocation, skip or converter SNR offset fields; the spectral extension and enhanced coupling flags are 0; AHT is off.
- **Header** (`eac3_output_frame_header`): stream type 0 (independent), substream 0, `frmsiz`, `fscod`, `numblkscod`, `acmod`, `lfeon`, bsid 16, `dialnorm`, no compression gain, no mixing metadata. The info metadata is written when `dsur_mode` is set on a stereo stream (`ac3_validate_metadata`: bsmod 0, copyright 0, original 1, `dsurmod`, headphone and surround EX not indicated, no production information).
- **CRC** (`output_frame_end`): a single crc2 over bytes 2 to the end, with the crcrsv flip when it equals the sync word.
- **Options**, parsed like `av_opt_set` when the encoder opens (EINVAL exits 234, ERANGE 222, before any output): `-b:a`/`-ab`, `dialnorm`, `dsur_mode`, `stereo_rematrixing`, `channel_coupling`, `cpl_start_band`. `center_mixlev` and `surround_mixlev` are the first two entries of `ff_ac3_enc_options`, which the E-AC-3 class skips: Native neither parses nor applies them (even `abc` or `5`), and the port ignores them the same way.
- **Default codec.** Without `-c:a`, a WAV input written to `.eac3`/`.ec3`/`-f eac3` encodes with `eac3`. The ac3 muxer with `-c:a eac3` and the eac3 muxer with `ac3`/`ac3_fixed` fail like Native (`ac3 muxer supports only codec ac3 for type audio`, exit 234) after the encoder options are validated; Native leaves an empty file, the port writes nothing.

## Outputs

| Output | Notes |
|---|---|
| raw `eac3` (`.eac3`, `.ec3`, `-f eac3`) | Frames back to back (`ff_raw_write_packet`). |
| Matroska (`.mka`, `.mkv`, `-f matroska`) | `A_EAC3`, `DefaultDuration` of `256 * num_blocks` samples, `CodecDelay` from the 256-sample `initial_padding`, `DiscardPadding` on the padded last frame; requires `-bitexact`. |
| MP4 (`.mp4`, `-f mp4`) | `ec-3` v0 entry with `dec3` (`data_rate` is the largest `8 * frame_size * sample_rate / (num_blocks * 256) / 1000` over all packets, one independent substream, bsid 16, bsmod 0, no dependent substreams) and `btrt`; the `dby1` brand; the priming edit. Frames of fewer than six blocks are joined into six-block samples (`handle_eac3`): the sample lasts the summed duration, but `end_pts` (tkhd, mvhd and the edit list) takes the duration of the packet that completed it, and an incomplete last sample is dropped. |

## Refused before any output

The fixed-point arithmetic (`eac3` is float only) and the float encoder outside `darwin-arm64`; the mixing and info metadata options (`dmix_mode`, the Lt/Rt and Lo/Ro levels, `dheadphone_mode`, `dsurex_mode`, `mixing_level`, `room_type`, `ad_conv_type`, `copyright`, `original`, `per_frame_metadata`), `cutoff`, `audio_service_type`; non-WAV input, unmasked multichannel WAV and layouts outside the encoder's list (Native remixes), other sample rates (Native resamples), `-ar`/`-ac`/`-sample_fmt`, filters, time selection and `-frames`; MOV, M4A, MPEG-TS and MPEG program stream output (Native accepts them; not ported) and other muxers; Matroska without `-bitexact`; an MP4 stream shorter than one six-block sample (Native writes a `moov` without a track). Dependent substreams, further independent substreams, AHT, spectral extension and enhanced coupling are never produced by the upstream encoder either.

A bit rate too low for the layout makes `ff_ac3_encode_frame` fail (`Bit allocation failed. Try increasing the bitrate.`, exit 234). As for AC-3, the port runs a first encoding pass whenever `ac3BitAllocationMayFail` (here an upper bound of the E-AC-3 header, side information and worst exponent run split against the smallest frame) cannot rule the failure out, and exits 234 without creating the output; Native writes the earlier frames.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`, ffmpeg sha256 prefix `1b86106f46cf`), default cpuflags. No workerd, Linux or production evidence.

- `tests/differential/eac3-encoder.test.ts`
  - Raw E-AC-3 in all 16 layouts × 48/44.1/32 kHz × the default and the 19 AC-3 table bit rates: 883 byte-exact files and 77 bit-allocation failures where Native fails too (port: exit 234, no output).
  - Arbitrary bit rates for stereo 48 kHz, 5.1 44.1 kHz, mono 32 kHz and 4.0 48 kHz: off-table rates, the minimum, maximum and maximum + 1 of every block count (1/2/3/6 blocks) and `b 0`: 71 byte-exact files, 25 matching bit-allocation failures and 20 `invalid bit rate` errors with Native's status and message.
  - Options on six layout/rate/bit-rate combinations (including a three-block 2/2 stream): rematrixing, coupling forced/off/auto, every `cpl_start_band` with forced coupling, `dialnorm`, `dsur_mode` (info metadata on stereo), and the ignored `center_mixlev`/`surround_mixlev`: 228 files.
  - All six WAV sample formats × mono/stereo/5.1(side): 18 files.
  - 19 frame-boundary lengths (1 to 20000 samples) × six layout/rate/bit-rate combinations (six, three, two and one blocks per frame) × raw `.eac3`/`.ec3`, Matroska (`-bitexact`, `-fflags +bitexact`) and MP4 (with and without `-bitexact`): 632 byte-exact files and 52 MP4 refusals where Native's file has no sample; 6 default-codec/`-f` files; a 300-frame 44.1 kHz stream as raw, MP4 and Matroska at off-table rates.
  - 13 option, bit rate and muxer errors with Native's exit status and message, 24 explicit refusals without output, a mid-stream bit allocation failure, the Node launcher (`tools/cli/run.mjs`) for raw (six and two blocks), Matroska and MP4, and the codec API on planar frames of 6, 3, 2 and 1 blocks.
- `tests/unit/eac3-encoder.test.ts`: the rate plan against an independent restatement (block count, words per frame, table code, the error limits) for every layout and rate, the frame size average, frames decoded by the independent E-AC-3 decoder port (valid CRC, header fields read by a separate bit parser and by `parseAc3Header`, the frame exponent strategy syntax and converter strategies, no concealment, >18 dB reconstruction), the dsur_mode info metadata, the bit allocation bound against actual failures, the `dec3` box against a restatement of ETSI TS 102 366 F.6, and option parsing and routing.
- The AC-3 parity suites (`tests/differential/ac3-encoder.test.ts`, `tests/unit/ac3-encoder.test.ts`) pass unchanged except for one unit refusal row: `-c:a eac3` is no longer refused as such, so the row now checks the E-AC-3 MOV refusal.
