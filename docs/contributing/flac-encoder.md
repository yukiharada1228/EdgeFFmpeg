# FLAC encoder

`encoder.flac` ports `libavcodec/flacenc.c` with the LPC analysis of `libavcodec/lpc.c`, `lpc_functions.h` and the residual helpers of `flacdsp_lpc_template.c`. It writes complete `.flac` files through a new encoding muxer, `flac` in the container registry, which ports the header, VORBIS_COMMENT, padding and STREAMINFO rewrite of `libavformat/flacenc.c`. Output is byte-exact with the pinned darwin-arm64 Native reference (`.build/reference/ffmpeg`) on the scope below. Packet hashes match Native `-f framemd5`.

| File | Role |
|---|---|
| `packages/avcodec/src/flac/encoder.ts` | `FlacEncoder`: init, frame analysis, Rice search, exact bit count, frame writing, MD5, flush STREAMINFO. |
| `packages/avcodec/src/flac/encoder-lpc.ts` | Welch window, autocorrelation, Levinson-Durbin, coefficient quantization, lpc16/lpc32 residuals. |
| `packages/avcodec/src/flac/encoder-fma.ts` | Exact double fused multiply-add (fast error-free path, BigInt fallback). |
| `packages/avcodec/src/flac/encoder-bits.ts` | MSB-first bit writer, FLAC CRC-8/CRC-16, incremental MD5. |
| `packages/containers/src/flac/encode-mux.ts` | `flac` descriptor (`.flac`, `-f flac`), encoder options, header writer, two-pass muxing. |
| `packages/containers/src/registry-descriptor.ts` | `ContainerMuxer.encoder` and `ContainerMuxOptions.encoding`: the encoding-muxer hook. |
| `packages/avformat/src/index.ts` | The PCM path feeds an encoding muxer intermediate PCM and a replay of the same samples. |

## Scope

- **Inputs.** Headerless raw PCM (`-f s16le`, `s24be` and the rest) and WAV, when the decoded sample format is s16 or s32. That covers pcm_s16le/be, pcm_u16, pcm_alaw, pcm_mulaw (coded as 16 bits), pcm_s24, pcm_u24, pcm_s32 and pcm_u32 (coded as 24 bits, `samples >> 8`, as flacenc does when `bits_per_raw_sample` is not above 24). The encoder sees the decoded samples unchanged. The muxer receives them as intermediate pcm_s16le or pcm_s32le.
- **Channels and rates.** 1 to 8 channels. Any rate below 1048576 Hz: table rates, kHz, decahertz and Hz codes, or STREAMINFO-only rates.
- **Options.** `-c:a flac` (the default for `.flac` and `-f flac`). `-compression_level` -1 (default 5) to 12. `-lpc_type` none, fixed or levinson (or -1 to 2). `-prediction_order_method` estimation, 2level, 4level, 8level, search or log (or -1 to 5). `-ch_mode auto`, `-exact_rice_parameters 0`, `-multi_dim_quant 0` and `-lpc_passes 1`, which change nothing. `-bitexact` and `-fflags +bitexact`, input and output `-t`/`-to`, `-y`/`-n`/`-hide_banner`.
- **Frame size.** ffmpeg opens an encoder without `AV_CODEC_CAP_VARIABLE_FRAME_SIZE` with the first filtered frame's sample count. For WAV and raw PCM that is the demuxer packet span (4096 at 44.1/48 kHz, 512 at 8 kHz), or fewer samples when `-t`/`-to` or the file is shorter. The level's block time therefore does not choose the block size on this path. When nothing is selected it depends on why. An output `-t 0` is applied only after the encoder opens, so the encoder still gets the first decoded frame: one packet span, or fewer samples when the file is shorter. A 1001-sample file gives block size 1001. A file under 16 samples gets Native's `invalid block size` (exit 234). A source with no samples, whether an empty WAV data chunk or a zero-byte raw input, never produces a frame. ffmpeg's `close_output` then opens the encoder with a dummy frame of 0 samples. `avctx->frame_size` stays 0, and `flac_encode_init` uses `select_blocksize(rate, block_time_ms[level])`, for example 4608 at 44.1 kHz for level 5 and 1152 for level 0. An input `-t 0` is not a limit on this path, so the whole file is encoded, the same as Native. The frames after the first are frame-size chunks, and the last one is shorter. A first frame below 16 samples is Native's `invalid block size` EINVAL (exit 234).
- **Header.** `fLaC`, then the flushed STREAMINFO. Native writes the init STREAMINFO first and rewrites the flushed one at offset 8 in `flac_write_trailer`. Next comes VORBIS_COMMENT, with vendor `Lavf63.1.102` and `encoder=Lavf63.1.102`, or vendor `ffmpeg` and no tags under `-bitexact`/`-fflags +bitexact`. `flac_init` adds `WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x…` for a native-order mask within 0x3ffff that is not one of FLAC's layouts (mono, stereo, 3.0, quad, 5.0, 5.1, 6.1, 7.1). For example 5.1(side), back 5.1 and 5.1 written as `FL+FR+FC+LFE+BL+BR` carry the tag. The header ends with 8192 bytes of padding.

### Two passes instead of a trailer seek

Outputs here are sequential `WriteHandle`s. The flushed STREAMINFO (MD5, min/max frame size and sample count) is only known after the last frame. The muxer therefore runs the encoder twice:

1. Over `options.encoding.replay()`, a fresh decode of the same selected samples, to get the flushed STREAMINFO.
2. Over the real packets, writing the header and then the frames.

The second pass must reproduce the first STREAMINFO exactly, or the output is aborted. The PCM path builds the replay from `selectedPackets()`. That is possible because an encoding muxer refuses filters, conversions and retiming. No encoded frame is buffered: memory is the encoder state of both passes plus one regrouping frame (`encoder.scratchBytes`, which enters the PCM memory plan as `outputScratchBytes`).

## Arithmetic

The integer paths ported literally are:

- stereo mode estimation;
- wasted-bit removal, which upstream ends at the first channel without wasted bits;
- fixed predictors with the residual limit and the `obits + i` check after the loop, where `i` is `max_order + 1`;
- `lpc_encode_choose_datapath` with int32-wrapping lpc16, int64 lpc32 and the residual-limit fallback;
- Rice sums with upstream's `uint64` wrap of `rice_encode_count`, folded back into exact arithmetic;
- the LOG/SEARCH/n-level order searches with their `UINT32_MAX`/`UINT64_MAX` sentinels;
- the verbatim fallback against `max_framesize` (which shrinks for the short final frame).

These paths depend only on integer arithmetic and are identical on every reference.

Levinson analysis is double precision. The reference object code (`libavcodec/lpc.o`, Apple clang 21, `-ffp-contract=on`) was disassembled to find its contraction sites:

- the Welch window's `1 - w*w` (`fmsub`, also as vector `fmls`);
- the autocorrelation `sum += d[i]*d[i-j]` pairs (`fmadd`);
- Levinson's `err *= 1 - r*r`, `r -= lpc[j]*autoc[i-j-1]` and `lpc[j] = f + r*b` (`fmadd`/`fmsub`/`fmla`);
- quantization's `error -= lpc*(1<<sh)`.

Two in-order reductions are vectorized with split multiplies, so their results depend on the vector length:

- the final even autocorrelation lag;
- the Levinson reflection sum from order 9 on.

Each multiplies eight terms per iteration without fusion, adds them in order, then finishes with fused scalar steps. `encoder-lpc.ts` reproduces exactly that order. `lrintf` converts to float first (`fcvt`), then rounds to nearest even (`frintx`).

No libm function is reached: this Welch window has no `cos`, and `fabs`/`lrintf` are inline. Because these sites are specific to darwin-arm64, Levinson LPC is refused when the backend's `numericProfile` is not `darwin-arm64`, which covers compression level 3 and up unless `-lpc_type` is none or fixed. The integer-only levels 0 to 2 and `-lpc_type none|fixed` run on any profile.

## Refusals

Every refusal happens before the output is created.

| Request | Result |
|---|---|
| `-c:a` other than flac (including copy and PCM codecs) | Native's `Invalid audio stream. Exactly one FLAC audio stream is required.`, exit 234 |
| `-compression_level` above 12 | `invalid compression level: N`, exit 234 |
| out-of-range `-lpc_type`/`-prediction_order_method`/`-lpc_passes` values | Native's `Value … out of range […]`, exit 222 |
| non-decimal option values (expressions, `5.0`) | refused as unsupported |
| more than 8 channels, rates of 1048576 Hz and up, a first frame below 16 samples | Native's messages, exit 234 |
| `-lpc_type cholesky` | Cholesky (`libavutil/lls.c`) is not ported |
| `-lpc_passes` above 1 | refused (it only affects Cholesky) |
| `-ch_mode` other than auto, `-exact_rice_parameters 1`, `-multi_dim_quant 1` | refused |
| `-lpc_type levinson` at levels 1 and 2 | refused: `min_prediction_order` 0 makes upstream index order -1 (undefined behaviour; Native's `search` method then fails with "Bad frame count") |
| other flac options (`-lpc_coeff_precision`, prediction/partition order bounds, `-frame_size`, `-strict`) | unsupported options |
| `-af`, `-ar`, `-ac`, any `-ss`, `-frames` | refused for FLAC encoding |
| u8/s8/float/double sources | refused: they need a sample-format conversion |
| WAV with metadata beyond ISFT, AIFF/AU/W64/other containers | refused: Native copies that metadata into VORBIS_COMMENT. The WAV reader now marks LIST/INFO entries other than ISFT, other LIST types and unknown chunks (`WavInfo.tags`). An ISFT-only WAV is accepted, because the muxer's own encoder tag replaces it, or `-bitexact` drops it. |
| FLAC input | still routed to the FLAC backends (re-encoding FLAC is not implemented) |

## Evidence

On the pinned macOS arm64 oracle (`.build/reference`, ffmpeg sha256 `1b86106f…`):

- `tests/differential/flac-encoder.test.ts`:
  - 48 complete-file comparisons through the Node filesystem (1000-byte reads and writes): levels 0, 2, 5 and 8; mono, stereo and 5.1; 44.1 and 48 kHz; 16-bit and 24-bit WAV; odd lengths so every final frame is short. For the same 48, all 336 packet lines (size, MD5 and the flush packet's `S=1` STREAMINFO side data) match Native `-c:a flac -f framemd5`.
  - 174 further byte-exact files (333-byte I/O):
    - every level 0 to 12 at 16 and 24 bits;
    - 90 LPC type × order method × level combinations;
    - 3.0, quad, 5.0, 5.1(side), back 5.1, 6.1 and 7.1 layouts;
    - 8/11.025/12.345/22.05/32/64/96/192 kHz rates;
    - pcm_s32le, A-law, mu-law and raw s24be inputs;
    - `-guess_layout_max 0`, `-bitexact`, `-fflags +bitexact`;
    - input and output `-t`/`-to`, `-t 0`;
    - ISFT-tagged WAV with and without `-bitexact`.
  - 31 byte-exact files where nothing is selected, plus STREAMINFO block-size checks:
    - empty stereo, mono 24-bit and 5.1 WAV at levels 0, 1, 5, 8 and 12;
    - zero-byte s16le/s24le raw inputs, and input or output `-t 0` on an empty WAV;
    - output `-t 0` on 1001-, 2001-, 16- and 10007-sample sources, WAV and raw, at levels 0 and 5.
  - A provider filesystem with 7-byte reads and 61-byte writes, and the `tools/cli/run.mjs` launcher, both byte-exact at levels 0, 5 and 8.
  - 22 refusals (including output `-t 0` on a 9-sample file), checked against Native's exit status, with no output created.
- `tests/unit/flac-encoder.test.ts`:
  - an independent naive FLAC reader (bitwise CRCs, BigInt prediction) round-trips 270 encodings losslessly, checking STREAMINFO, MD5, frame numbers and the verbatim bound;
  - block-size, rate and UTF-8 frame-number coding;
  - the fast `fma` against the exact BigInt `fusedMultiplyAdd` on 20009 operand triples;
  - Welch, autocorrelation and Levinson against a scalar restatement with explicit fused and split steps;
  - quantization and `lrintf`, the bit writer, CRCs and MD5 against naive versions;
  - option parsing, header bytes and the registry descriptor;
  - muxer regrouping, bounded writes, commit-once and abort-once (replay mismatch, count mismatch, misalignment, budget, cancellation, failing abort);
  - CLI routing, refusals and the numeric-profile rule.

The comparisons ran on macOS arm64 only. Linux references, Workers/R2 runs, the audio checkpoint pipeline, FLAC-to-FLAC re-encoding, filters and conversions before the encoder, attached pictures, chapters and tag carriage remain unimplemented or unverified.
