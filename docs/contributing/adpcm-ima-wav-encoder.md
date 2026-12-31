# adpcm_ima_wav encoder

`-c:a adpcm_ima_wav` encodes the PCM output path's audio into IMA ADPCM blocks. The output is WAV
(WAVE_FORMAT_IMA_ADPCM), framecrc, framemd5, framehash, md5, hash, crc, streamhash or null. It is a port of the
pinned FFmpeg 9.0.2 `libavcodec/adpcmenc.c` non-trellis path. Output is byte-exact with the pinned Native reference
on the scope below. Notices: `packages/avcodec/NOTICE-IMA-WAV-ENCODER`.

## Pieces

```mermaid
flowchart LR
  PCM[PCM path: decode, filters, -ac, -ar, time selection] -->|s16 frames, as for pcm_s16le| Pack[avformat: encodeImaWavPackets]
  Pack -->|frame_size blocks, padded last frame| Enc[avcodec: createImaWavEncoder]
  Enc --> Pack
  Pack -->|block_align packets, pts, duration, skip-samples side data| Mux[containers: WAV / frame hash / hash / null]
```

- `packages/avcodec/src/ima-wav-encode.ts` ports `adpcm_encode_init`:
  - `frame_size = (block_size - 4 * channels) * 8 / (4 * channels) + 1`
  - `block_align = block_size`
  - `bit_rate`
  - the power-of-two check

  It also ports `adpcm_ima_compress_sample` (C truncating division, `av_clip_int16`, step index clipped to 0..88) and the
  block layout. Each channel has a header: the first sample as le16, the step index and a zero byte. Then come 4-byte
  groups of eight nibbles per channel, interleaved by channel. Each block restarts the predictor from its first sample.
  The step index carries over between blocks, starting from zero as in native's zeroed `priv_data`.
- `packages/avformat/src/ima-wav-encode-packets.ts` regroups the converted samples into `frame_size` frames, as
  fftools' buffersink frame size does. It pads a short last frame with silence (`encode.c` `pad_last_frame`). It sets
  the packet properties as `encode_set_packet_props` does:
  - `pts = dts =` the frame's first sample.
  - `duration` is the frame duration. The ffmpeg CLI sets `AV_CODEC_FLAG_FRAME_DURATION`, so the padded last packet
    keeps its real sample count.
  - The padded last packet has one `AV_PKT_DATA_SKIP_SAMPLES` side data: skip 0, discard `frame_size - duration`.
- `packages/avformat/src/ima-wav-encode-options.ts` parses `-block_size` (`-block_size:a`, `-block_size:a:0` and
  `-block_size:0` too) as `av_opt_set` does for an `AV_OPT_TYPE_INT` option:
  - The value is an `av_expr` expression with the constants `default` (1024), `max` (8192), `min` (32), `none` and `all`.
  - A parse failure is exit 234. A value outside 32..8192 is exit 222. The result is `llrint`ed.
- `packages/containers/src/wav-mux.ts` writes `ff_put_wav_header` for this codec:
  - tag 0x0011 and `bits_per_sample` 4
  - `bytespersec = sample_rate * block_align / frame_size` (int64 division, low 32 bits)
  - `cbSize` 2 and `wSamplesPerBlock = frame_size`
  - above 48 kHz: WAVEFORMATEXTENSIBLE with `cbSize` 24, the IMA GUID, then `wSamplesPerBlock`

  wavenc adds the `fact` chunk with the total of the packet durations. With zero packets the count wraps to 1, as for
  G.711. The `LIST/INFO ISFT` chunk is written unless `-bitexact`. Each packet is validated as one `block_align` block
  with contiguous timestamps.
- framecrc prints `, S=1, Skip Samples, 10, 0x%08x`. framehash and framemd5 print `, S=1, 10, <hex>` (format version 2).
  adpcm_ima_wav has no extradata, so there is no `#extradata` line.

The PCM path treats `adpcm_ima_wav` as `pcm_s16le` up to the encoder. Native converts to `s16p` with the same
arithmetic; only the layout is planar. So every supported sample-format conversion, `-ac` remix, `-ar` resample,
`-ss`/`-t`/`-to` selection and stateless filter feeds the encoder native's samples. The rules that pin scalar
arithmetic (`-cpuflags 0` for float input, rematrix and resampling) are the same as for `pcm_s16le`.

## Refusals

Muxers that native refuses for this codec fail with native's status before any output exists. Native creates an
empty file first. The port creates nothing.

| Output | Status | Native message |
| --- | --- | --- |
| raw PCM formats (`s16le`, `u8`, `alaw`, …) | 234 | `<fmt> muxer supports only codec <pcm codec> for type audio` |
| `aiff` | 234 | `Could not write header` (no tag) |
| `au`, `ircam` | 234 | `unsupported codec` |
| `sox` | 234 | `invalid codec; use pcm_s32le or pcm_s32be` |
| `rso` stereo / rate ≥ 65536 | 183 | `RSO only supports mono` / `Sample rate must be < 65536` |
| `rso` mono | 176 | `ADPCM in RSO` is not implemented (PATCHWELCOME) |

The encoder's own errors come before the muxer's, as in native, where the encoder opens before the muxer writes its
header:

- `-block_size` that is not a power of two: 234, `block size must be power of 2`.
- An unparsable value: 234.
- An out-of-range value: 222.

`-block_size` with a PCM encoder is ignored. The port reports an `unused-option` diagnostic, matching native's warning.

Native accepts these, but the port refuses them explicitly (`unsupported-command`, exit 1) before any output:

- `-f w64`, which native writes with `ff_put_wav_header`. It is not ported.
- More than two channels. Native downmixes automatically to the encoder's mono/stereo layouts; that is not ported.
- A non-canonical mono/stereo mask, or an unguessed layout (`-guess_layout_max` below the channel count).
- `-frames`. Native counts `frame_size` encoder frames.
- Timestamp-changing filters (asetpts, atrim and other clocked chains), and a nonzero first output timestamp.
- `-block_size:v` and other stream specifiers.
- `-trellis`, which the CLI parser does not accept. Only the non-trellis path is ported.
- A NaN `-block_size`. Native passes it to `llrint`'s undefined conversion.

Compressed inputs keep their own backends. IMA WAV input refuses re-encoding (`Unsupported IMA WAV PCM codec`).
FLAC input refuses it through the FLAC output resolver (`Unsupported FLAC PCM codec`).

## Evidence

`tests/differential/adpcm-ima-wav-encoder.test.ts` compares the port with the pinned Native binary at test time
(macOS arm64, reference sha256 `1b86106f…`):

- **200 WAV files, compared byte for byte:**
  - mono and stereo
  - 8000, 11025, 44100, 48000 and 96000 Hz (extensible header)
  - 0, 1, 2041 and 9000 samples
  - default, 32, 512, 2048 and 8192 block sizes
  - every third file `-bitexact`
- **108 listings, plus 6 null runs:** framecrc, framemd5, framehash (default and `-hash sha160`), md5, hash, crc,
  streamhash and framemd5 `-hash crc32`. Cases include 0 and 1 samples, exact multiples of `frame_size` and one
  sample past them, with and without `-bitexact`.
- **48 WAV and framecrc files after conversion:**
  - u8, s24le, s32be, f32le, f64be, alaw, mulaw and s16be raw input
  - s24 WAV, AIFF and mono WAV input
  - mono to stereo and stereo to mono
  - down- and up-resampling
  - input and output `-ss`/`-t`/`-to`
  - float and fixed volume, anull chains, apad (`pad_len`, `whole_len`) and asetnsamples
- **4 round trips:** the port decodes its own file with its adpcm_ima_wav decoder and gets the same PCM as native
  decoding the native file, including the encoder's padding.
- **16 refusals** with native's exit status and message fragment. None leaves an output file.
- **Explicit refusals:** 6 native-accepted paths, the IMA WAV re-encode, `-trellis`, and the unused `-block_size`
  warning with byte-identical PCM.
- **3 launcher runs** (`tools/cli/run.mjs`): whole files match.

`tests/unit/adpcm-ima-wav-encoder.test.ts` covers:

- the geometry of every power-of-two block size
- an independent restatement of the quantizer and block layout, over three consecutive blocks so the step index
  carries over
- a decoder round trip with bounded error
- ownership, frame shape and cancellation
- `-block_size` parsing and statuses
- frame regrouping, padding and side data
- the WAV header fields (WAVEFORMATEX, extensible, fact wrap)
- framecrc/framehash side-data rows
- registry routing and refusals

There is no workerd, Linux or production Cloudflare evidence for this encoder yet.
