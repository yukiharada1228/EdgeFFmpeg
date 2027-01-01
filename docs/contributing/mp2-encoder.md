# MP2 (MPEG audio Layer II) encoders and the raw mp2 muxer

The `mp2` and `mp2fixed` encoders of the pinned FFmpeg 9.0.2
`libavcodec/mpegaudioenc.c` are ported to TypeScript, together with the raw
`mp2` muxer of `libavformat/rawenc.c`. They run on the finite PCM output path
(`createMediaBackend`), next to the [adpcm_ima_wav](adpcm-ima-wav-encoder.md)
and [adpcm_ms](adpcm-ms.md) encoders. Native is not executed at runtime and
there is no fallback. The decoders for the same codec are described in
[MP1/MP2](mp2.md).

## Encoder (`@edge-ffmpeg/avcodec`, `src/mp2-encode.ts`)

`createMp2Encoder({arithmetic, sampleRate, channels, bitRate})` is one
`MpegAudioContext`. `arithmetic: 'float'` is `ff_mp2_encoder` (the one
`-c:a mp2` and the mp2 muxer select), `'fixed'` is `ff_mp2fixed_encoder`
(`is_fixed`). Only the quantizer differs between the two.

- **`mpa_encode_init`** (`planMp2Encoder`). The rate must be one of
  `CODEC_SAMPLERATES` (44100, 48000, 32000 Hz, or the MPEG-2 LSF rates 22050,
  24000, 16000 Hz). `avctx->bit_rate` is converted to `int` (low 32 bits,
  `BigInt.asIntN(32)`) and divided by 1000 with C truncation, then looked up in
  the Layer II column of `ff_mpa_bitrate_tab`. The codec default `b=0` selects
  index 14 (384 kb/s, or 160 kb/s for LSF) and sets `avctx->bit_rate`; any
  other value outside the table fails with `bitrate %d is not allowed in mp2`
  (`AVERROR(EINVAL)`). The frame size uses the binary32
  `a = (float)(bitrate * 1000 * 1152) / (freq * 8.0)`: `frame_size = (int)a * 8`
  and `frame_frac_incr = (int)((a - floor(a)) * 65536.0)`.
  `ff_mpa_l2_select_table` picks the allocation table and `sblimit`.
- **Tables** (`mp2EncoderTables`). `filter_bank` is `ff_mpa_enwindow` rounded
  to 14 fractional bits and mirrored. `scale_factor_table`,
  `scale_factor_mult` and `scale_factor_inv_table` call libm `exp2` with
  arguments `k / 3.0`. `referenceExp2` (the portable `2 ** x`, see
  `src/mp3/reference-libm.ts`) gives the reference host's values for every one
  of them; the differential suite compares all tables, including the binary32
  bits of `scale_factor_inv_table`, with the pinned source compiled against the
  static libavcodec. The reference object code turns `/ (1 << 20)` into a
  multiply by `2^-20` and the `(int)(x * 2^k)` conversions into `fcvtzs` with
  fraction bits; both are exact, so the port computes the C expressions.
- **Analysis filter** (`filter`, `idct32`). The circular `samples_buf` with its
  `memmove` wrap, the 8-tap window sums and the fixed-point `idct32` butterfly
  (`MUL(a, b) = (int64)a * b >> 15`) are literal ports with C `int` wrap-around
  (`|0`, `Math.imul`). Every `MUL` product is below 2^53, so doubles are exact.
- **Scale factors** (`compute_scale_factors`). `av_log2`, the two-compare index
  search, index 62 for near-silence, and the 25 transmission cases of
  `scale_diff_table`.
- **Bit allocation** (`psycho_acoustic_model`, `compute_bit_allocation`). There
  is no psychoacoustic model: every subband gets `(int)(fixed_smr[i] * 10)`.
  The greedy loop adds the padding byte when the 16.16 `frame_frac`
  accumulator wraps, then allocates by the largest SMR until nothing fits.
- **Quantizer** (`encode_subbands`).
  - Float: `a = (float)sample * scale_factor_inv_table[sf]` is a binary32
    product (`Math.fround(Math.fround(sample) * inv)`), then
    `(int)((a + 1.0) * steps * 0.5)` in double. The pinned arm64 object code
    does exactly this (`fmul s`, `fcvt d`, `fadd`, two `fmul d`, `fcvtzs`); it
    has no fused multiply-add here.
  - Fixed: shift or multiply to 15 bits by `scale_factor_shift`, then
    `(q1 * mult) >> 15`, `+ (1 << 15)`, clamp at 0, `(q1 * (unsigned)steps) >> 16`,
    all with 32-bit wrap-around.
  - Both clamp to `steps - 1` and group 3/5/9-step triples.
- **Frame** (`encode_frame`). Header (no CRC, private bit 0, stereo or mono,
  mode extension 0, original, no emphasis), allocations, scfsi, scale factors
  and samples, then zero padding bits.

## Framing (`@edge-ffmpeg/avformat`, `src/mp2-encode-packets.ts`)

The PCM chain converts to s16 exactly as it does for `pcm_s16le`;
`AV_SAMPLE_FMT_S16` is the encoder's only input format, so these are the
samples native feeds it. `encodeMp2Packets` regroups them into 1152-sample
frames (the buffersink frame size), as in `encode.c` and `mpa_encode_frame`:

- `pts = dts = frame pts - 481` (`initial_padding = 512 - 32 + 1`), duration 1152.
- A short last frame is padded with silence (`pad_last_frame`). Because
  `last_audio_frame` is set, `encode_set_packet_props` adds the initial padding
  to its duration and caps it at 1152: `min(n + 481, 1152)`. When that leaves a
  discard, the packet carries `AV_PKT_DATA_SKIP_SAMPLES` with discard
  `1152 - duration`.
- There is no flush packet (no `AV_CODEC_CAP_DELAY`).

`mp2StreamTotals` derives, before any packet exists, the packet count, the
byte total from the padding pattern and the muxed duration. WAV sizes its
header with them, and the mp2 muxer checks its output against them.

`-b:a`, `-b:a:0`, `-b:0` and `-ab` (fftools `opt_bitrate`) set the `b` option;
the last one wins. `parseMp2BitRate` is `av_opt_set` for this
`AV_OPT_TYPE_INT64` option:

- `av_expr_parse_and_eval` with SI suffixes (`k`, `M`, `Ki`, `B`, ...) and the
  constants `default` (200000), `max` (INT64_MAX), `min` and `none` (0) and
  `all` (-1).
- A parse error or a NaN result exits 234 (`Unable to parse "b" option value`).
- A value outside [0, INT64_MAX] exits 222 (`Value %f for parameter 'b' out of range [0 - 9.22337e+18]`).
- Otherwise the value is rounded with `llrint`; exactly `(double)INT64_MAX`
  stores INT64_MAX.

The option and the `bitrate ... not allowed` refusal happen before any output
is opened. Native creates an empty output file for the latter, because the
encoder opens with its first frame; the port refuses first.

## Muxers

- **mp2** (`@edge-ffmpeg/containers`, `src/mp2-raw.ts`). `-f mp2` or the
  `.mp2`, `.m2a` and `.mpa` extensions. The default codec is `mp2`, so a command
  without `-c:a` uses the float encoder. `ff_raw_write_packet` writes every
  payload verbatim; there is no header, trailer or metadata. Any other codec
  fails like `init_muxer`: `mp2 muxer supports only codec mp2 for type audio`,
  exit 234.
- **WAV.** `ff_put_wav_header` for `AV_CODEC_ID_MP2`:
  - Tag 0x50 with bits per sample 0.
  - `block_align = (144 * bit_rate - 1) / sample_rate + 1` and
    `bytespersec = bit_rate / 8`, both stored in an `int`, then written as
    le16/le32.
  - The 22-byte `MPEG1WAVEFORMAT` extension (`cbSize 22`).
  - A `fact` chunk of `maxpts - minpts + last_duration`.
  - The odd data pad byte and the `LIST/INFO` software tag unless `-bitexact`.
- **framecrc, framemd5, framehash, md5, hash, crc, streamhash, null.** Rows
  print the negative first timestamps and the `S=1` skip-samples suffix. mp2
  has no extradata line.

Native refusals are reproduced with their statuses before any output: raw
PCM muxers (`<fmt> muxer supports only codec ...`), AIFF, AU and IRCAM
(`unsupported codec`) and SoX all exit 234; RSO exits 183.

## Refused (native accepts)

All of these are refused before any output:

- Input rates outside `CODEC_SAMPLERATES`. Native inserts an implicit
  resampler; use `-ar`.
- More than two channels (native's automatic downmix) and unguessed layouts.
- `-frames`, timestamp-changing filters (`asetpts`, clocked filters) and a
  nonzero first output timestamp.
- W64, AVI, Matroska and MPEG-TS output. Native writes mp2 into them.
- Plain `-b` (native applies it to video), and `-b:a` with codecs other than
  mp2/mp2fixed.
- Decoded MPEG audio, FLAC, MP4/Matroska/MPEG-TS and audio source graph
  (`-filter_complex sine`) inputs. These routes keep their own codec refusals.
- Stream copy into the mp2 muxer. This stays with the MP3 copy route, which
  refuses it.

## Evidence

`tests/differential/mp2-encoder.test.ts` (11 tests) runs the pinned reference
at test time:

| test | checks |
| --- | --- |
| init | `tools/differential-runner/mp2/encoder-oracle.c` compiles the pinned `mpegaudioenc.c` against the static libavcodec. For 792 combinations of encoder, channel count, rate and requested bit rate (420 plans, 372 refusals, including 64-bit values whose `int` conversion wraps), status, `avctx->bit_rate`, `frame_size`, `initial_padding`, lsf, indexes, frame bits, padding increment, table and sblimit match. So do `filter_bank`, `scale_factor_table`, `scale_diff_table`, `total_quant_bits`, `scale_factor_shift`/`mult` and the binary32 bits of `scale_factor_inv_table`. |
| raw | 360 `.mp2` files: both encoders × mono/stereo × 6 rates × (default + 14 bit rates). |
| lengths | 13 lengths around frame boundaries (0–11111 samples) × default/`mp2fixed`/`mp2` through `.mp2`/`.m2a`/`.mpa` and `-f mp2`: 52 files. |
| frame/hash | 7 streams × 9 muxers (framecrc, framemd5, framehash, framehash sha160, md5, hash, crc, streamhash, framemd5 crc32) × `-bitexact`: 126 listings, plus null. |
| WAV | 6 streams × 5 encoder/bit-rate choices (including `160000.6` and a 64-bit value whose low 32 bits are valid) × `-bitexact`: 60 files. |
| bit rate | 16 spellings and expressions of the `b` option. |
| conversions | 27 profiles (PCM formats, float with `-cpuflags 0`, WAV/AIFF input, `-ac`, `-ar`, input/output `-ss`/`-t`/`-to`, volume, apad, asetnsamples) × {mp2 raw, mp2fixed framecrc}: 54 outputs. |
| round trip | The port decodes its own output (default fixed and `mp2float` decoders) exactly as native decodes its own: 8 comparisons. |
| refusals | 23 native statuses and messages with no output; 11 explicit refusals. |
| launcher | 3 Node launcher runs, and the FLAC and MPEG audio input refusals. |
| API | 6 direct codec API encodes. |

`tests/unit/mp2-encoder.test.ts` (11 tests) needs no native binaries:

- A restatement of `mpa_encode_init` (Float32Array store, ISO Layer II table
  and Annex B table choice) for 192 cases, and the padding pattern.
- The init tables from `Math.pow`.
- An independent Layer II frame reader written from ISO 11172-3. Each frame's
  header matches the decoder's `decodeMpaHeader` and frame length, the codes
  are in range, and only zero padding follows.
- A decode round trip through `Mp3Decoder`: best alignment at exactly 481
  samples, SNR above 40 dB.
- The option parser, framing, totals and skip samples.
- The registry and the muxer.
- WAV geometry checks.
- 12 outputs byte-exact with digests recorded from the reference.

Evidence comes from the current darwin-arm64 host only. `exp2` on another
libm (the linux-x64 profile) is not verified. No workerd, Linux or production
runs are claimed.

WAV input into the MPEG program stream muxers (`.mpg`, `.vob`, `.dvd`, `-f vcd/svcd`), where mp2 is the default audio codec, is encoded by `packages/avformat/src/mpegps-audio.ts` with the same framing (16-bit mono/stereo input at the encoder rates), alone or beside encoded MPEG-1/2 video. See [MPEG program stream muxers](mpegps-muxer.md).
