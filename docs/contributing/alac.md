# ALAC (Apple Lossless) encoder and decoder

The `alac` encoder and decoder of the pinned FFmpeg 9.0.2 (`libavcodec/alacenc.c`, `libavcodec/alac.c`,
`libavcodec/alac_data.c`, the C paths of `libavcodec/alacdsp.c`) are ported to TypeScript and wired into the
MOV family (`mp4`, `mov`, `ipod` for `.m4a`), Matroska (`A_ALAC`) and the framecrc/framemd5 listings. Native is not
executed at runtime and there is no fallback. See `packages/avcodec/NOTICE-ALAC` and `packages/avformat/NOTICE-ALAC`.

```ts
await ffmpeg.exec(['-i','/in.wav','-c:a','alac','/out.m4a']);                      // ipod, ftyp 'M4A '
await ffmpeg.exec(['-i','/in.wav','-c:a','alac','-compression_level','1','/out.mov']);
await ffmpeg.exec(['-i','/in.wav','-c:a','alac','-fflags','+bitexact','/out.mkv']);
await ffmpeg.exec(['-i','/in.m4a','-c:a','pcm_s24le','/out.wav']);                  // decode
```

## Codec (`@edge-ffmpeg/avcodec`, `src/alac/`)

- **`AlacEncoder`** (`encoder.ts`) is one `AlacEncodeContext`. `sampleFormat` is the encoder input upstream
  negotiates: `s16p` (16 bits) or `s32p` (24 significant bits, left justified; `bits_per_raw_sample` is always 24).
  `alac_encode_init`: frame size 4096, `compression_level` `FF_COMPRESSION_DEFAULT` (-1) selects 2 and anything else
  is clipped to 0..2, Rice parameters 40/10/14 with `rice_modifier` 4, `min_prediction_order`/`max_prediction_order`
  4/6 (range 1..30, `invalid prediction orders: min=%d max=%d` when max < min), and the 36-byte magic cookie
  (`alacEncoderExtradata`): size, `alac`, frame size, bit depth, the three Rice bytes only above level 0, channels,
  `get_max_frame_size`, the int `sample_rate * channels * bits` average bit rate and the rate.
- **Frames.** `write_frame` walks `ff_alac_channel_elements` (SCE/CPE) through `ff_alac_channel_layout_offsets`.
  Level 0 is verbatim (channel-interleaved `put_sbits`); levels 1 and 2 extract the 8 extra bits of 24-bit input,
  choose the stereo mode from second-order residual sums (`estimate_stereo_mode`), take the fixed order-6
  coefficients (level 1) or `ff_lpc_calc_coefs` Levinson with `ORDER_METHOD_EST`, precision 9, shifts 0..9 and
  zero shift 1 (level 2), run the adaptive `alac_linear_predictor` on a copy of the coefficients, and Rice-code the
  residuals with the zero-run escape. A frame larger than `get_max_frame_size` is rewritten verbatim.
- **LPC floating point.** Level 2 uses `src/flac/encoder-lpc.ts`, the port of `lpc.c` that models the
  darwin-arm64 `lpc.o` (fused `fmadd`/`fmsub` where the compiler contracts, the vectorized in-order reductions as
  unfused products, `lrintf` through binary32). The route refuses level 2 under the `linux-x64` numeric profile
  (the x86 build runs SSE2 window/autocorrelation assembly that is not modelled).
- **Packet buffer.** `ff_alloc_packet` gives `4 * max_frame_size` bytes and `put_bits.h` uses a 32-bit `BitBuf`
  on arm64 (64-bit on x86_64). When a tiny multichannel frame's headers and coefficients exceed that buffer,
  `put_bits` drops the words that do not fit ("Internal error, put_bits buffer too small") and `flush_put_bits`
  asserts, so Native aborts with SIGABRT (exit 134). The encoder counts the bits past the buffer and applies the same
  rule: an abort is refused (`AlacEncodeError` code `native-abort`), and a drop that leaves no pending bits falls
  back to verbatim as Native does. For example, three channels with one sample abort at level 1 but not level 2.
- **`AlacDecoder`** (`decoder.ts`): `alac_set_info` (max samples per frame up to 4096 * 4096), sample sizes 16
  (`s16p`), 20, 24 and 32 (`s32p`, left justified), up to 8 channels in `ff_alac_ch_layouts`
  (mono, stereo, 3.0, 4.0, 5.0, 5.1, 6.1(back), 7.1(wide)), SCE/CPE/LFE elements, `rice_decompress` with
  `get_unary_0_9`, prediction type 15, `lpc_prediction` with uint32 wrap-around and coefficient adaptation,
  `decorrelate_stereo`, `append_extra_bits` (with the `extra_bits_bug` order as an option) and the error rules of
  `alac_decode_frame` (an element error is fatal only while bits remain; no END tag is invalid data; a packet that
  decodes fewer channels returns no frame).

## Encoding route (`packages/avformat/src/alac-encode.ts`)

Selected when the output's last audio codec option is `alac` (`-c:a`, `-c`, `-codec:a`, `-acodec`, `:a:0`/`:0`
forms). Input is one WAV file (`-f wav` or a RIFF/WAVE signature) holding `pcm_s16le` (encoded as `s16p`) or
`pcm_s24le` (as `s32p`, the pcm decoder's left-justified s32). Frames are 4096 samples with a short last frame
(the buffersink frame size and `AV_CODEC_CAP_SMALL_LAST_FRAME`), packet pts/dts are the first sample and the
duration is the frame length.

Options, parsed like `av_opt_set` (expressions with `default`/`max`/`min`/`none`/`all`, `llrint`, exit 234 for a
parse failure, 222 for a value out of range, before any output): `-compression_level` (INT_MIN..INT_MAX),
`-min_prediction_order`, `-max_prediction_order` (1..30), each also with `:a`, `:a:0` and `:0`. Prediction orders
with max < min exit 234 (`alac_encode_init` EINVAL) without creating the output (Native leaves an empty file).
`-map 0`/`0:a`, `-vn`/`-sn`/`-dn`, `-bitexact`, `-fflags +bitexact` and `-map_metadata 0|-1` are accepted.

Outputs (`-f` or the extension, as `av_guess_format` picks them):

| Output | Layout |
| --- | --- |
| `ipod` (`.m4a`, `.m4b`, `.m4v`) | ftyp `M4A `, SoundDescription v0 with `bits_per_raw_sample`, the cookie atom (`mov_write_extradata_tag`), `udta/meta/ilst/©too` without bitexact |
| `mp4` (`.mp4`) | ftyp `isom`/0x200 with `isom iso2 mp41`, the same entry plus `btrt` (`calculate_mpeg4_bit_rates`: average from the sample bytes, maximum `max(128000, average)` because the codec parameters keep the 128000 `ab` default) |
| `mov` (`.mov`) | SoundDescription v1 (compression id -2, 4096 samples per packet, bytes per sample 2) with `wave` (`frma`, the cookie atom, terminator) and `chan` (mono 0x640001, stereo 0x650002), `udta/©swr` without bitexact; mono and stereo at rates up to 65535 only (v2 is refused) |
| `matroska` (`.mkv`) | `A_ALAC`, CodecPrivate = cookie minus its 12-byte atom header, BitDepth 16/24, DefaultDuration 4096/rate, track tag `ENCODER=Lavc alac`; requires `-bitexact`/`-fflags +bitexact` (random UIDs otherwise, as for the PCM Matroska path) |
| `framecrc`, `framemd5` | `#extradata` line, then one row per packet |

The MOV family writes the `mdat` size before the samples, so the route encodes twice: the first pass (which every
output runs, before the output opens) sizes the packets and finds the frames Native would abort on; the second pass
streams the packets into the writer. Stream parameters come from `mov-variant.ts` (`MovWriterMode` adds `mp4`, used
only by this path).

Refused before any output exists: inputs other than WAV; `pcm_s32le` (Native warns and truncates to 24 bits),
`pcm_u8`, float and A-law/mu-law WAV; channel layouts other than the ALAC layout for the channel count (Native
converts them through swresample), including more than two channels without a WAVEFORMATEXTENSIBLE mask; WAV
LIST/INFO metadata for container outputs unless `-map_metadata -1`; empty input; `-b:a`, `-ar`, `-ac`,
`-sample_fmt`, `-frame_size`, filters, `-movflags`, input options; `3gp`/`3g2`/`psp` (Native's `Could not find tag for
codec alac`, exit 234, raised where `avformat_write_header` fails: after the encoder option refusals, exit 222/234,
and `alac_encode_init`'s invalid prediction orders, exit 234); every other muxer. CAF output (`-f caf`/`.caf`) and
ALAC in CAF input (decode, and stream copy into CAF) are covered by [CAF](caf.md).

## Decoding route (`packages/avformat/src/alac-decode.ts`)

- MP4/MOV (declared `mp4`/`mov`/`m4a` or ftyp-first): `mp4AlacExtradata` finds the `alac` atom after a v0 entry
  or inside the `wave` atom of a QuickTime v1 entry (`mov_read_alac`, `mov_read_wave`); the MP4 demuxer accepts
  SoundDescription v1 for `alac` entries only when this route asks for it (`quickTimeAlac`), so ALAC MOV to MP4
  stream copy stays refused (Native rewrites the entry as v0 `alac` + `btrt`). Channels and rate come from the cookie
  (`mov_finalize_stsd_codec`). A udta holding only the encoder string is accepted for WAV/AIFF/AU output (the muxer
  replaces it); edit lists that produce skip samples are refused.
- Matroska `A_ALAC` (declared `matroska` or probed): the 12-byte atom header is prepended to CodecPrivate
  (`matroskadec.c`); CodecDelay, attachments, BlockAdditions and non-audio tracks are refused.
- Outputs are those of the decoded-audio transform (WAV, AIFF, AU, raw PCM, framecrc, framemd5) with `-c:a`, `-f`,
  `-frames:a`, `-map`, `-map_metadata`, `-bitexact`. Frames are interleaved to s16/s32 (an exact repacking); `s32`
  reaches `pcm_s16le` through the usual `>> 16` conversion.

## Evidence

Native reference `.build/reference/ffmpeg` (darwin-arm64 pin), checked through `pinnedReference()`.

`tests/differential/alac.test.ts` (10 tests), every comparison byte for byte:

- 96 m4a encodes (s16/s24, mono/stereo, six signal shapes, default and levels 0/1/2) and 144 decodes of the Native
  files (pcm_s16le, and pcm_s24le for 24-bit).
- Frame-boundary lengths 1, 2, 5, 7, 31, 4095, 4096, 4097, 8192 and 12289 (m4a plus a framemd5 decode each), seven
  rates from 8 kHz to 192 kHz in m4a and mp4 (the entry rate halved above 65535) with decodes.
- 24 prediction-order ranges (1..30, exercising the vectorized Levinson reductions) and 10 option spellings.
- 140 tiny multichannel frames (2..8 channels, 1..8 samples, levels 1 and 2): where Native encodes they match,
  where Native aborts (SIGABRT) the port refuses without output.
- 148 container outputs: `.m4a`, `.m4b`, `.mp4`, `.mov`, `-f ipod|mp4|mov|matroska`, `.mkv`, framecrc and framemd5,
  with no flag, `-fflags +bitexact` and `-bitexact`, mono/stereo, 16/24-bit, levels 0/1 in MOV.
- 1 to 8 channels in the ALAC layouts, 16/24-bit: m4a, mp4, mkv and framemd5 encodes, m4a/mkv/mp4 decodes (112).
- Four Apple `afconvert` fixtures (`tests/fixtures/alac`, 16/24-bit, mono, stereo and 5.1; regenerated by
  `generate.mjs` on macOS, hash-pinned in `manifest.json`) decoded to WAV, pcm_s24le WAV, raw PCM, AU, AIFF,
  framecrc and framemd5; declared `-f mov|mp4|m4a|matroska` inputs, a MOV (v1 `wave`) input and `-frames:a`.
- Refusals with Native's exit codes (234 for invalid prediction orders, unparsable options and 3gp/3g2; 222 for
  out-of-range options), the same option refusals combined with 3gp/3g2/psp outputs (Native's order), 15 scoped
  refusals and ALAC MOV to MP4 stream copy (Native succeeds by rewriting the entry), none creating an output.
- The Node launcher (`tools/cli/run.mjs`) for m4a, mov, mkv encodes and a decode.

`tests/unit/alac.test.ts` restates the cookie bytes, `get_max_frame_size` and the channel tables, writes the
verbatim bitstream bit by bit for 1..8 channels, checks the verbatim fallback, lossless round trips over every level,
layout and signal, the encoder/decoder refusals, the put_bits abort rule, the movenc.c ALAC sample entries
(v0, v0 + `btrt`, v1 + `wave`/`chan`) and ftyp brands, the `alac` atom search, the option parser and the backend
routes with an in-memory filesystem.

Not covered: Workers/workerd runs, Linux reference evidence (level 2 is refused under `linux-x64`), ALAC stream
copy between containers other than CAF to CAF ([CAF](caf.md)), and encoding from inputs other than WAV. ALAC MOV (QuickTime v1 entry) stream copy is
refused; copying ALAC from a v0 m4a/mp4 entry through the generic MP4 stream-copy path was already accepted before this
port and is not byte-exact with Native (pre-existing, not claimed).
