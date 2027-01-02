# WMA v1/v2 encoders and the ASF muxer (wmav1, wmav2, asf)

This item ports the Windows Media Audio 1 and 2 encoders (`encoder.wmav1`, `encoder.wmav2`, `libavcodec/wmaenc.c`) and the `asf` muxer (`muxer.asf`, `libavformat/asfenc.c`) from the pinned FFmpeg 9.0.2 tree (GitHub issue #39). It builds on the WMA decoder port ([wma.md](wma.md)) and the ASF demuxer ([asf-support.md](asf-support.md)).

`ffmpeg -i in.wav out.wma` (also `.asf`, `.wmv`, `-f asf`), `-c:a wmav1`/`wmav2`, `-b:a`, `-packet_size` and `-f framecrc`/`framemd5` produce files byte-identical to the pinned arm64 Native reference at its default cpuflags.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/wma/encoder.ts` | `wmaenc.c`: `encode_init`, `apply_window_and_mdct`, `init_exp`, `encode_exp_vlc`, `encode_block`, `encode_frame`, `encode_superframe`, plus a `put_bits.h` writer. The `ff_wma_init` state comes from the decoder port: a `WmaDecoder` is opened with the encoder's extradata, and its failures (-1, `AVERROR_PATCHWELCOME`) are passed on. |
| `packages/avcodec/src/wma/mdct-forward.ts` | The forward `AV_TX_FLOAT_MDCT`: `ff_tx_mdct_fwd_float_c` over the NEON split-radix FFT model, with the `FF_TX_MAP_SCATTER` parity map. |
| `packages/containers/src/asf/mux.ts` | `asfenc.c`: `asfHeader` (`asf_write_header1`, for the first call and the trailer rewrite) and `AsfPacketWriter` (`asf_write_packet`, `put_frame`, `put_payload_header`, `flush_packet`, `put_payload_parsing_info`). It also holds `ff_put_wav_header` with `FF_PUT_WAV_HEADER_FORCE_WAVEFORMATEX` for the WMA codecs. |
| `packages/avformat/src/wma-encode.ts` | Routing, option planning and refusals, the WAV source (PCM decoding, the conversion to fltp, frame_len framing with silence padding), encoder packet timestamps, the rescale to 1/1000 and `avoid_negative_ts`, a first pass for the trailer's header values, and the framecrc/framemd5 listings. |

The route is dispatched before input probing, next to the ALAC and AC-3 encoders. It is taken when the single output names `wmav1`/`wmav2`, or when it resolves to the asf muxer (`-f asf`/`asf_stream`, or `.asf`/`.wma`/`.wmv` with no `-f`). A WAV whose format tag is a WMA-family tag goes to the WMA decoder route instead, which refuses re-encoding.

## Encoder

- **Init.**
  - `flags2` is 1, so the encoder uses VLC exponents only: no bit reservoir and no variable block length.
  - The extradata is 4 bytes for v1 and 10 bytes for v2.
  - ms-stereo is used for two channels.
  - `block_align` is `bit_rate * frame_len / (sample_rate * 8)`, at most 32768. `frame_size` and `initial_padding` are both `frame_len`.
  - The `EINVAL` failures use Native's messages and exit 234: too many channels, a sample rate above 48 kHz, and a bit rate below 24000.
- **Windowing and the MDCT.** The previous frame's windowed half, then the frame scaled by `2*32768/frame_len` (NEON `vector_fmul_scalar`), reversed-windowed (`vector_fmul_reverse`) and windowed (`vector_fmul`). Every product is rounded to binary32. The forward transform has scale 1.0. Its pre- and post-rotations contract each CMUL as the reference `tx_float.o` does (fnmul + fmadd, fmul + fmadd). The sub-FFT is `ff_tx_fft_sr_ns_float_neon` of 256 to 1024 points. The twiddles use the reference libm `cos`/`sin` model, rounded to binary32. A non-finite first coefficient is Native's `Input contains NaN/+-Inf`.
- **Quantisation.**
  - `init_exp` uses the fixed exponent 20, so every band has the value `ff_exp10(1.25)` in binary32, which is also `max_exponent`.
  - `mult = (float)(ff_exp10(total_gain * 0.05) / max_exponent) * mdct_norm`. Here `mdct_norm = 1/(float)n4`, and for v1 it is also multiplied by `sqrt(n4)`.
  - Each coefficient is the binary32 quotient `coef / (exponent * mult)`. It is range-checked against [-32768, 32767] and `lrint`ed (ties to even).
  - `ff_exp10` is the reference `exp2` model of `M_LOG2_10 * x`.
- **Bitstream.**
  - The block holds, in order: the ms-stereo bit; a `channel_coded` bit per channel; the total gain in 7-bit groups; one zero `high_band_coded` bit per high band when `use_noise_coding` is set; then the exponent VLC deltas (for v1, a 5-bit first value).
  - Coefficients are run/level codes. An escape writes `coef_nb_bits` for the level and `frame_len_bits` for the run, and fails when the level does not fit. The EOB code is written only after a trailing run. v1 stereo aligns after each channel.
- **Gain search.** It tries gains 64, 32, ... 1 below 128, then steps up linearly while the frame is still too big. As in C, the packet holds the *last* `encode_frame` attempt. A frame that never fits is Native's `Invalid input data or requested bitrate too low, cannot encode` (EINVAL). The block is padded with `N` bytes to `block_align`.
- **Framing.**
  - The filter graph hands the encoder `frame_len`-sample frames. The last one is padded with silence by `pad_last_frame`, and its packet duration stays `frame_size`.
  - The packet pts is `frame pts - initial_padding`: the first packet is at `-frame_len`.
  - There is no delay flush, so the samples still in the last window are never coded, as in Native.
- **Input.** PCM WAV: `pcm_u8`, `pcm_s16le`, `pcm_s24le` (decoded to s32) and `pcm_s32le`, mono or stereo with the default mask. swresample converts them to fltp exactly: `(x - 0x80) * 2^-7`, `x * 2^-15` and `(float)x * 2^-31`. The encoder bit rate is the `ab` default of 128000 unless `-b:a`/`-ab` gives one. That option is parsed like `libavutil/opt.c` (expressions and SI suffixes; EINVAL 234, ERANGE 222).

## Muxer

- **Header** (`asf_write_header1`). The objects come in this order:
  - the header object, with the object count `3 + has_title + !!metadata + streams`;
  - file properties:
    - the zero `ff_asf_my_guid`, the file size and `ff_asf_avtime_to_filetime(0)`;
    - the packet count, `duration + preroll` and `duration` in 100 ns units;
    - preroll 3100 ms, flags 2 (seekable), min and max `packet_size`, and the summed bit rate;
  - the header extension, empty here (no languages, no aspect ratio);
  - the extended content description, holding `mux.c`'s `encoder` tag converted by `ff_asf_metadata_conv` to `WM/EncodingSettings = Lavf63.1.102`, or nothing with `-bitexact`;
  - the audio stream properties:
    - the concealment-spread GUID, then the `FORCE_WAVEFORMATEX` WAV header (tag, channels, rate, `bit_rate/8`, `block_align`, 16 bits, cbSize and the extradata), with its real size patched in;
    - the error-correction data: span 1 and `block_align` (or 0x190 for 0);
  - the codec list: "Windows Media Audio V8" for wmav2, `wmav1` for v1, and the 2-byte format tag;
  - the data object header.

  The trailer's rewrite has the same size, so a first pass computes its values before any output is opened: the file size, data size, packet count and duration.
- **Packets** (`put_frame`, `flush_packet`).
  - A packet starts in multiple-payload mode when its first payload is shorter than `packet_size - 46`, and in single-payload mode otherwise. In single-payload mode, large payloads are split into fragments of `packet_size - 26` bytes, one per packet.
  - Each payload header is 15 bytes in single-payload mode and 17 in multiple-payload mode: the stream number (audio never sets the key bit), the media object number, the offset, 8 bytes of replicated data (object size and presentation time + 3100), and, in multiple-payload mode, a 16-bit length.
  - An audio payload that does not fit starts a new packet. A payload exactly one byte short of the room is split as `frag_len1 - 2`.
  - A packet is flushed at 63 payloads, when its room runs out, or when a timestamp is more than 65535 ms past the packet start.
  - The parsing information is: 0x82 0 0, the length-type flags (multiple payloads, byte or word padding length), 0x5d, the padding length minus its own size, the send time (the first dts), the duration (the last dts - the first dts) and the payload count byte. The rest of the packet is zero.
- **Timestamps.** The encoder packets (1/sample_rate) are rescaled to the asf 1/1000 time base by `av_packet_rescale_ts` (`AV_ROUND_NEAR_INF`, symmetric around zero, with the rate's half truncated). They are then shifted by `avoid_negative_ts` (`asf_write_header` sets make_non_negative): the offset is minus the first dts. The file duration is the largest `pts + duration` in 100 ns units.
- **Index.** `asf_write_packet` clears `AV_PKT_FLAG_KEY` for audio, so `update_index` never runs and no simple index object is written for these files.
- **packet_size.** This is the muxer's private option. It accepts expressions, is `llrint`ed, and must lie in 100-65536. It is parsed after the encoder has opened, as Native applies it in `avformat_write_header`, so encoder failures win. An out-of-range value gives ERANGE 222, and an unparsable one gives `Error setting option packet_size to value ...` with EINVAL 234.

## Refused before any output

- Inputs other than integer PCM WAV: float PCM, WMA-in-WAV re-encoding (through the decoder route), ASF or other containers, empty WAV data, WAVEFORMATEXTENSIBLE masks other than mono/stereo, and WAV input metadata without `-map_metadata -1`.
- `-ar`, `-ac`, `-sample_fmt`, filters, `-ss`/`-t`/`-to`/frame limits, `-metadata`, `-an`, `-c:a copy`, other codecs into the asf muxer, other muxers for the encoders, `asf_stream`, `-packet_size` without the asf muxer, and bit rates above 2147483647 (Native's float-to-int conversions saturate there).
- **Video streams.** No video can reach this route, because its input is WAV. ASF-to-ASF stream copy of the wmv/msmpeg4 streams the demuxer supports is not ported. It would need the video stream properties, BITMAPINFOHEADER, key-frame index and interleaving paths of `asfenc.c`, and the stream copy timestamp model into a muxer other than framecrc. Such commands are refused with a clear message, as is every ASF or other non-WAV input.
- **Encoder and muxer open failures.** These are raised with Native's message and exit status, but before any output exists, whereas Native has already created an empty output file by then: `encode_init` EINVAL, `packet_size` ERANGE/EINVAL, and the `b` option parse errors.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`), default cpuflags:

- `tests/differential/wma-encoder-asf.test.ts` compares complete files and exit statuses:
  - **Main matrix.** Both encoders at 22.05, 44.1 and 48 kHz, mono and stereo, at the default, 64k and 128k, as `.wma` (with the encoder tag) and `-bitexact .asf`: 72 files.
  - **Other cases.** 53 files:
    - the 8, 11.025, 16 and 32 kHz classes at 24k, 48k (v1) and 320k;
    - 3000k and 1500k single-payload fragments, 24k, and `-packet_size` 100, 1000.6, 65536 and 2300;
    - `-f asf` and `.wmv`, `-map 0:a -vn`, `-fflags +bitexact -acodec -ab`;
    - the u8, s24 and s32 inputs;
    - inputs shorter than a frame, of exactly two frames and of one sample more, and a full-scale tone at 24k.
  - **framecrc/framemd5.** 8 listings of both encoders.
  - **Round trip.** For 4 encodes made by EdgeFFmpeg, the asf demuxer's `-c copy -f framecrc` equals Native's. The demuxed payloads, put in a WAV, decode to f32le and framemd5 identically to Native.
  - **CLI launcher.** 3 outputs through `tools/cli/run.mjs`.
  - **Failures.** 7 open failures with Native's exit status and message (bit rate 20k/0/abc, 96 kHz, 3 channels, `packet_size` 50/abc).
  - **Refusals.** 12 refusals with no output.
- `tests/unit/wma-encoder-asf.test.ts` checks:
  - the forward MDCT against its definition at 512, 1024 and 2048 points;
  - `block_align`, `frame_len` and the extradata against their formulas;
  - the init errors;
  - a decode of the encoder's packets by the decoder, against the input signal (SNR);
  - the padding and the NaN refusal;
  - the ASF header read back by the demuxer;
  - the packet filling against a naive reassembly, for 7 packet and payload size pairs;
  - the pts and packet size refusals;
  - the millisecond rescale against a naive rounding;
  - the route and option planner.
