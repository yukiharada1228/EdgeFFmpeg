# Opus decoder

Opus audio in Ogg (`.opus`, `.ogg`), Matroska and WebM files is decoded in TypeScript on
the pinned FFmpeg 9.0.2 model of the native `opus` decoder (`libavcodec/opus/dec.c`), which
produces 48 kHz `fltp`. Native is not executed at runtime and there is no fallback. The opus
encoder is not ported.

## Decoder (`@edge-ffmpeg/avcodec`, `src/opus/`)

`OpusDecoder` is opened from the OpusHead extradata like `opus_decode_init`. `decode(packet)`
returns one frame (planar float samples in the output channel order) or `null`;
`decode(null)` drains it (`AV_CODEC_CAP_DELAY`). It throws `OpusError` with the code
`invalid-data` where the reference returns `AVERROR_INVALIDDATA` for the packet (the route
drops the packet, as Native does with "Error submitting packet to decoder"). Header problems
throw `OpusHeaderError`.

- **OpusHead (`parse.ts`).** `ff_opus_parse_extradata`: version, pre-skip, output gain and
  channel mapping families 0 and 1. Family 1 reads the table in the Vorbis channel order, up
  to eight channels. Copied channels (a repeated index) and silent channels (255) are kept.
  Family 2 (ambisonics) and 255 are validated like the reference and then refused. So is a
  silent channel that follows the channel of the same stream output. The reference's zeroed
  `ChannelMap` of a silent channel points at stream 0, channel 0, so `opus_decode_packet`
  hands that output to the silent plane and leaves the real channel to uninitialized frame
  pool memory.
- **Framing.** `ff_opus_parse_packet`: TOC, codes 0 to 3, padding, VBR lengths, the 1275-byte
  and 120 ms limits where the reference checks them, and self-delimited multistream
  sub-packets. As in the reference, a CBR code 3 packet whose padding is longer than the
  packet parses to a negative frame size. Its frames then fail in the range decoder's init
  and are replaced by silence.
- **Range decoder (`rc.ts`).** This is `rc.c` with the checked big-endian `get_bits` reader.
  The reader keeps reading the bytes that follow a frame (the next frame, the next
  sub-packet, then the 64 zero padding bytes) until its index stops at `size*8 + 8`. Raw bits
  are read backwards from the frame end.
- **SILK (`silk.ts`).** This is the whole `silk.c`: LSF decoding and stabilization, the
  Levinson stability check with the RFC 8251 overflow rule, LSF interpolation, pitch and LTP,
  the excitation with its LCG, the LBRR frames (decoded, not synthesized), and mid/side
  unmixing. The float code follows `silk.o`:
  - The re-whitening and LPC synthesis sums are vectorized by clang. The first `order & ~3`
    products are rounded and added in order (all 16 taps for WB, 8 of the 10 taps for NB/MB).
    The remaining taps are fused.
  - The five LTP taps are fused.
  - `silk_unmix_ms` is computed as the object code does, including the negated form of the
    right channel during the weight interpolation.
- **CELT (`celt.ts`, `pvq.ts`).** This covers `dec_celt.c` and `celt.c`:
  - coarse energy (`fma(max(-9, e), alpha, prev) + value`), TF changes, the bit allocation,
    and fine and final energy;
  - band quantization: folding, the hybrid folding rule of RFC 8251, intensity and dual stereo,
    band splitting, `celt_cwrsi`, the spreading rotation, haar recombination and the
    Hadamard interleave;
  - anti-collapse, denormalization, downmix, the postfilter transition (its mixed double/float
    expression contracted as `dec_celt.o`), and deemphasis.
  - `exp2f` and `cosf`/`sinf` (which clang fuses into `__sincosf_stret`) are the host libm's
    and are reproduced in `libm.ts` (below).
- **Inverse MDCT (`mdct.ts`).** This is `av_tx` `AV_TX_FLOAT_MDCT` of 120 to 960 points with
  scale `-1/32768`. On darwin-arm64, `av_tx_init` selects `ff_tx_mdct_pfa_15xM_inv_float_c`
  over `ff_tx_fft4_fwd_float_neon`, `ff_tx_fft8_ns_float_neon`, `ff_tx_fft16_ns_float_neon`
  and `ff_tx_fft32_ns_float_neon`. The port builds the compound input map with the embedded
  3x5 PFA map, the output CRT map and the scatter sub-transform map. The fft3/fft5 arithmetic
  follows `tx_float.o`: each `CMUL`/`SMUL` fuses its first product and rounds its second. The
  4- and 8-point codelets were added to the shared NEON model in
  `packages/swresample/src/tx-float.ts`.
- **DSP (`dsp.ts`).**
  - `ff_opus_postfilter_neon` and `ff_opus_deemphasis_neon` run lane by lane.
  - `vector_fmac_scalar` runs 16 samples per step. It only terminates on multiples of 16, so
    other lengths are refused rather than guessed.
  - `vector_fmul_scalar` is ported as is; `vector_fmul_window` is shared with the AAC decoder.
- **Frames (`decoder.ts`).** This is `dec.c`: SILK-only, CELT-only and hybrid frames, the
  redundancy frames with `opus_fade` (computed as `dec.o` does), the CELT delay FIFO, the
  multistream sync FIFO, channel copy and silence, and the output gain applied after the
  copy. A copied channel therefore takes the gain twice, as in the reference. A frame that
  fails to decode is zeroed, as the reference does without `AV_EF_EXPLODE`.
- **SILK resampler.** `swr` goes through the swresample port (`SwrContext`). It is configured
  like `opus_decode_init`: fltp, mono/stereo, 48 kHz out and `filter_size` 16, with the NEON
  float kernels and the host `sin()` filter bank (`darwinSin`, now exported by
  `@edge-ffmpeg/swresample`). The initial silence of `silk_resample_delay` is fed first.
  `swr_convert` with a NULL input flushes on a CELT frame or a SILK rate change, and when
  draining. `swr_close` follows. The output gain uses the host `exp2()` (`ff_exp10`).

### Reference-host libm (`libm.ts`)

The CELT decoder calls `exp2f` (denormalization and anti-collapse) and `cosf`/`sinf` (the
spreading rotation). On the reference host they are neither correctly rounded nor equal to
V8's functions. `exp2f` differs from RN(2^x) for about two million binary32 arguments.

Both functions were read from libsystem_m and are reproduced operation for operation:

- `exp2f` uses a 1.5·2^45 shifter, a 128-entry table of RN(2^(j/128)) (computed with exact
  integer arithmetic, not copied) and a fused degree-2 polynomial.
- `__sincosf_stret` uses `x·2/π` rounded to a quadrant, factored polynomials in f² and the
  quadrant fix-up.

During development they matched the host over every binary32 argument (`exp2f`) and every
argument with 2^-12 ≤ |x| < 120 (`sincosf`). The differential suite compares dense and edge
arguments, and every angle `celt_exp_rotation` can produce, with the host through the oracle.

## Routes (`@edge-ffmpeg/avformat`)

Opus decoding shares the Vorbis route (`vorbis-decode.ts`, generalized with a decoder
descriptor) and the decode.c/ffmpeg_dec.c frame logic (`vorbis-frames.ts`, now
`decodePacketAudioFrames` over a `PacketAudioCodec`; `opus-frames.ts` adapts the decoder).

- **Inputs.** One Ogg (`-f ogg` or probed; `.opus` and `.ogg`), Matroska or WebM input with
  one selected Opus stream.
- **Outputs.** WAV, AIFF (up to two channels), AU, raw PCM, framecrc and framemd5.
- **Options.** `-c:a opus`, `-apply_phase_inv` (the decoder's boolean AVOption, as an input
  option), `-frames:a`, `-map`, `-map_metadata` and `-bitexact`.
- **Ogg.** The packets, pre-skip (`skip_samples` on the first packet) and granule end trimming
  come from the existing `oggparseopus.c` port, shifted by the CLI's `ts_offset`.
- **Matroska/WebM.** The `A_OPUS` CodecPrivate (OpusHead) is the extradata.
  - CodecDelay is subtracted from every block timecode. It also becomes `initial_padding` and
    the first packet's `skip_samples`, at 48 kHz for `AV_CODEC_ID_OPUS`.
  - DiscardPadding becomes `discard_padding`, converted at the track rate. Tracks whose
    SamplingFrequency is not 48000 are refused.
  - `ts_offset` is minus the smallest start time over every Opus track.
- **Drain.** After the last packet the decoder is drained with NULL packets. decode.c keeps
  `last_pkt_props` while draining, so the drained frame (the SILK resampler delay) takes the
  last packet's pts and its skip side data again:
  - `discard_padding` trims it again when it fits;
  - framecrc/framemd5 print the repeated pts;
  - the raw muxers ignore the non-monotonic dts (`AVFMT_NOTIMESTAMPS`).

  WAV codecs with a fact chunk would count `maxpts - minpts + last duration`. They are refused
  over such timestamps (the streams that end in SILK).
- **Frame bound.** The largest frame is bounded by the longest packet (read from the TOCs;
  Matroska reads each block's first bytes ahead) plus 96 delayed samples. That bound is what
  framecrc/framemd5 and `-frames` are admitted with. A frame beyond it is refused, not split.
- **ffprobe.** `-show_streams`/`-show_format` now cover single-track Matroska/WebM Opus (Ogg
  Opus already was).

## Errors and refusals

- A packet the decoder rejects (for example a code 3 packet with no frames) is dropped and
  counted for `-max_error_rate`. This matches Native.
- Refused before any output:
  - mapping families 2 and 255;
  - a silent channel after the channel of its stream output;
  - Matroska Opus at a SamplingFrequency other than 48000;
  - other Matroska audio codecs next to the decoded track;
  - fact-chunk WAV over timestamp gaps;
  - AIFF above two channels;
  - `-c:a libopus` (not in the reference build);
  - time selection, filters, `-ac`/`-ar`, `-cpuflags`, `-xerror` and `-max_error_rate`.

## Fixtures and tests

The pinned reference only encodes CELT, mono or stereo. So
`tests/fixtures/opus/generate.mjs` combines three sources:

- **`n-*`.** Streams from that encoder (20 ms, 10 ms and 2.5 ms, one without phase inversion),
  remuxed by the reference to WebM and Matroska.
- **`v-*`.** Packet runs cut from the RFC 6716/8251 decoder test vectors (pinned by SHA-256 in
  the generator) and wrapped into Ogg Opus by `ogg-writer.mjs`. They cover:
  - SILK NB/MB/WB at 10-60 ms, mono and stereo;
  - hybrid SWB/FB, also through a mono head;
  - CELT in every configuration and multi-frame packets;
  - the SILK/CELT transitions with redundancy frames;
  - the SILK bandwidth and mode switching that flushes the resampler.
- **`m-*`, `g-*`, `t-*`, `e-*`, `r-*`.**
  - multistream 5.1 from SILK, CELT and hybrid streams, whose different resampler delays
    exercise the sync FIFO;
  - a quad layout with a silent and a copied channel and a negative output gain;
  - a positive gain;
  - pre-skip with end trimming, and an end trim equal to the drained SILK delay;
  - one rejected packet;
  - the refused mapping families and silent-channel order.

The complete test vectors (all twelve, stereo and mono heads) decoded byte-exact with Native
during development. They are not checked in.

- `tests/unit/opus.test.ts` restates several pieces independently and checks the port against
  them:
  - the range decoder, from RFC 6716 section 4.1 and libopus `ec_laplace_decode`, with the
    reference's overread;
  - `ec_tell_frac`;
  - the packet framing of RFC 6716 section 3.2, with the reference's size checks;
  - the PVQ codeword decoding of RFC 6716 section 4.3.4.2, with a recursive V(N, K);
  - the OpusHead families and errors.

  It also covers the libm properties, the window tables, the decoder API and the drain rules
  of the frame source.
- `tests/differential/opus.test.ts` compares against the pinned reference:
  - the CELT float tables, `exp2f`/`sincosf`, 32 inverse MDCTs and 48 postfilter/deemphasis
    cases, through the pinned static libraries and host libm
    (`tools/differential-runner/opus/oracle.c`);
  - f32le decoding of every decodable fixture;
  - 16 output variants per fixture, including `-apply_phase_inv 0`;
  - the declared `-f ogg/matroska/webm/matroska,webm`;
  - the Node launcher;
  - the rejected packet;
  - ffprobe fields;
  - the refusals.
