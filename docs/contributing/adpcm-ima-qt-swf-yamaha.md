# adpcm_ima_qt, adpcm_swf and adpcm_yamaha

Three more ADPCM codecs from the pinned FFmpeg 9.0.2 `libavcodec/adpcm.c` and `adpcmenc.c` are ported in both
directions, for mono and stereo:

| Codec | Encoded into | Decoded from |
| --- | --- | --- |
| `adpcm_ima_qt` (ADPCM IMA QuickTime, `ima4`) | MOV (from WAV input), AIFF-C, frame/hash listings, null | MOV, AIFF-C |
| `adpcm_swf` (ADPCM Shockwave Flash) | FLV, frame/hash listings, null | FLV |
| `adpcm_yamaha` (ADPCM Yamaha) | WAV (tag 0x0020), frame/hash listings, null | WAV |

Decoded audio goes to raw PCM, WAV, AIFF, AU, framecrc and framemd5 (FLV input: no framecrc/framemd5, as for its AAC
and MP3 decoding). The non-trellis encoders only: the trellis search is not ported. Output is byte-exact with the
pinned Native reference on the scope below. Notices: `packages/avcodec/NOTICE-ADPCM-QT-SWF-YAMAHA`.

The encoders reuse the [adpcm_ima_wav encoder](adpcm-ima-wav-encoder.md)'s PCM output path and the shared IMA step
tables (`packages/avcodec/src/adpcm-tables.ts`, now also used by adpcm_ima_wav). This page describes what is specific
to the three codecs.

## Pieces

```mermaid
flowchart LR
  subgraph Encode
    PCM[PCM path: decode, filters, -ac, -ar, time selection] -->|s16 frames| Pack[avformat: encodeImaWavPackets]
    Pack -->|frame_size blocks, padded last frame| Enc[avcodec: createAdpcmEncoder]
    Enc --> Pack
    Pack -->|block_align packets, skip samples| Mux[containers: WAV tag 0x20 / AIFF-C ima4 / FLV codec 1 / frame hash / hash / null]
    WAV[WAV pcm_s16le] --> Mov[avformat: adpcm-ima-qt-mov.ts] -->|ima4 packets| MovMux[containers: mov-variant ima4 entry]
  end
  subgraph Decode
    In[mov.c / aiffdec.c / flvdec.c / wavdec.c packets] --> Src[avformat: adpcm-decode.ts]
    Src -->|one decoder call| Dec[avcodec: createAdpcmDecoder]
    Dec -->|s16 frame| Out[shared decoded audio transform: PCM / WAV / AIFF / AU / framecrc / framemd5]
  end
```

### Codecs: `packages/avcodec/src/adpcm-qt-swf-yamaha.ts`

`adpcm_encode_init`:

- `adpcm_ima_qt`: `frame_size` 64, `block_align` 34 × channels. No AVClass, so `-block_size` is never applied.
- `adpcm_swf`: `frame_size` 4096 ("according to the SWF spec"), `block_align = (2 + ch * (22 + 4 * 4095) + 7) / 8`:
  2051 bytes mono, 4101 stereo. No AVClass. `CODEC_SAMPLERATES` 11025, 22050 and 44100.
- `adpcm_yamaha`: `frame_size = block_size * 2 / channels`, `block_align = block_size`. `block_size` must be a
  power of two (`block size must be power of 2`, `AVERROR(EINVAL)`).
- `-trellis`: 0 encodes normally; a value above 16 or below 0 is `invalid trellis size` (`AVERROR(EINVAL)`, exit 234);
  1 to 16 (the trellis search) is refused as not implemented.

None of the encoders has `AV_CODEC_CAP_SMALL_LAST_FRAME`: the last frame is padded with silence, its packet keeps the
real duration and carries skip-samples side data (shared with adpcm_ima_wav).

The encoded frames (non-trellis `adpcm_encode_frame`):

- `adpcm_ima_qt`, per channel: a 16-bit header of the top 9 bits of the *unquantised* `prev_sample` and the 7-bit step
  index, then 32 bytes whose high nibble is the second sample. `adpcm_ima_qt_compress_sample` approximates |delta|
  against `step`, `step >> 1` and `step >> 2`. `prev_sample` and the step index carry across packets (the zeroed
  `priv_data` starts at 0).
- `adpcm_swf`: the 2-bit code size (2: 4-bit codes), then per channel the first sample (16 bits) and the step index
  clipped to 6 bits (`av_clip_uintp2`, carried across packets), then 4095 codes of `adpcm_ima_compress_sample`
  (shared with adpcm_ima_wav), channels interleaved, zero-padded to the byte.
- `adpcm_yamaha`: one byte per two interleaved samples, the low nibble from `status[0]`; `adpcm_yamaha_compress_sample`
  starts from predictor 0, step 127 and clamps the step to 127..24576.

The decoders (`adpcm_decode_frame`), one or two channels (`Invalid number of channels` otherwise):

- `adpcm_ima_qt`: `get_nb_samples` needs 34 × channels bytes and gives 64; one block is consumed per call, so a packet
  of several blocks decodes as several 64-sample frames (decode.c resubmits the rest). The block header sets the
  predictor and step index only when the step index changes or the predictor moves by more than 0x7f; a step index
  above 88 is `ERROR: step_index[n] = v` (`AVERROR_INVALIDDATA`). Output `s16p`.
- `adpcm_swf`: `get_nb_samples` counts 4096-sample blocks and the samples of a partial last block from the code size;
  `adpcm_swf_decode` handles 2- to 5-bit codes and consumes the whole packet.
- `adpcm_yamaha`: `buf_size * 2 / channels` samples; the state carries across packets.

The decoded frames reach the transform as interleaved `s16` (an exact repacking of `adpcm_ima_qt`'s `s16p`).

### WAV (adpcm_yamaha)

`ff_put_wav_header`: tag 0x0020, 4 bits, `block_align` = `block_size`, `cbSize` 0 and `bytespersec = bit_rate / 8`
with the encoder's default 128000 `bit_rate` (16000). Above 48 kHz, WAVEFORMATEXTENSIBLE with `cbSize` 22 and
subformat 0x20. The `fact` chunk holds the sample count. `openWav` reads tag 0x20 (`info.adpcmYamaha`): the duration
is always `data_size * 8 / (channels * 4)` (`av_get_exact_bits_per_sample` is 4) and packets follow
`ff_pcm_default_packet_size` (`block_align << av_log2(4 * rate * channels / 8 / block_align / 10)`).

### AIFF-C (adpcm_ima_qt)

`aiff_write_header`: FORM/AIFC, FVER, a 24-byte COMM (channels, the block count `aiff_write_trailer` patches in as
`(data_size - ssnd - 12) / block_align`, 4 bits per sample, the 80-bit rate, `ima4` and an empty Pascal name), SSND
with zero offset and block size, no ID3 trailer. `openAiffImaQt` reads it back; `aiff_read_packet` gives one block per
packet.

### FLV (adpcm_swf)

`get_audio_flags`: codec id 1 with the 16-bit flag (`bits_per_coded_sample` 4 leaves the 8-bit flag, which the ADPCM
case ORs over), the rate and stereo bits: 0x1f for 44.1 kHz stereo. `onMetaData` has `audiodatarate` 125 (the default
128000 `bit_rate / 1024`), `audiosamplesize` 16 and `audiocodecid` 1. One tag per 4096-sample packet, timed by
`av_packet_rescale_ts` into 1/1000. A duration that rescales to 0 ms (a last packet of a few samples) becomes
`guess_pkt_duration`'s `av_get_audio_frame_duration2` fallback, the 4096-sample frame size. The FLV muxer's default
audio codec (`adpcm_swf`, the reference has no libmp3lame) now encodes instead of being refused.

`flvdec.c` codec id 1 streams decode through `adpcm-decode.ts`; their copy routes (FLV to FLV, copy listings) are
refused because the copy packet durations are not modeled.

### MOV (adpcm_ima_qt)

`-c:a adpcm_ima_qt` with `-f mov` or a `.mov` output, from a `pcm_s16le` WAV input, owns its route
(`adpcm-ima-qt-mov.ts`, like ALAC encoding). `mov_init` marks `ima4` `audio_vbr` without a `sample_size`, so
`mov_write_audio_tag` writes SoundDescription v1: 16-bit samples, compression ID -2, 64 samples per packet, 0 bytes
per packet and per frame, 2 bytes per sample, no `wave` atom, then `chan`. Every packet is one stts sample (the last
one's duration the remaining samples). The other MOV-family muxers (`mp4`, `ipod`, `3gp`, …, or their extensions)
have no `ima4` tag: `Could not find tag for codec adpcm_ima_qt …`, exit 234.

Decoding reads `ima4` tracks (SoundDescription v0 or v1) through the MP4 demuxer with `quickTimeIma4`, one packet per
stts sample: `mov_build_index`'s per-sample branch.

## Refusals

### Encoding

Native refusals, with native's status and before any output:

| Output | Codecs | Status | Native message |
| --- | --- | --- | --- |
| raw PCM formats | all three | 234 | `<fmt> muxer supports only codec <pcm codec> for type audio` |
| `au`, `ircam` | all three | 234 | `unsupported codec` |
| `sox` | all three | 234 | `invalid codec; use pcm_s32le or pcm_s32be` |
| `rso` | all three | 183 | `Could not write header` |
| `aiff` | adpcm_swf, adpcm_yamaha | 234 | `Could not write header` |
| `wav` | adpcm_ima_qt | 178 | `Codec adpcm_ima_qt not supported in WAVE format` |
| `flv` | adpcm_ima_qt, adpcm_yamaha | 178 | `Audio codec '…' not compatible with FLV` |
| `w64` | adpcm_ima_qt | 255 | `Codec adpcm_ima_qt not supported` |
| `caf` | adpcm_swf, adpcm_yamaha | 183 | `unsupported codec` |
| `mp4` and the other MOV-family muxers | all three | 234 | `Could not find tag for codec … in stream #0, …` |
| `-block_size` | adpcm_yamaha | 234 / 222 | `block size must be power of 2`, unparsable / out of range |
| `-trellis` above 16 or negative | all three | 234 | `invalid trellis size` |

Refused explicitly (`unsupported-command`, exit 1) although native accepts them:

- `adpcm_swf` at a rate other than 11025, 22050 or 44100 Hz (native inserts a resampler to the closest supported rate).
- `-trellis 1` to `16` (the trellis search).
- `adpcm_swf` in WAV (`SF` tag), W64 and MOV, `adpcm_yamaha` in W64 and MOV, `adpcm_ima_qt` in CAF.
- MOV output from anything but a `pcm_s16le` mono/stereo WAV input, with filters, `-ac`, `-ar`, time options,
  `-movflags`, above 65535 Hz or from an empty input; WAV input tags need `-map_metadata -1`.
- The shared encoder-path refusals of adpcm_ima_wav: `-frames`, more than two channels, timestamp-changing filters.

### Decoding

- Filters, `-ac`, `-ar`, input and output time selection and stream copy (the ALAC decode route's option rules).
- `adpcm_ima_qt` MOV tracks whose stts is one entry of duration 1 (`mov_build_index`'s chunk packetization: QuickTime's
  own files and a one-sample file), tracks with an edit list other than one rate-1 entry from media time 0 covering the
  media, SoundDescription v2 and more than two channels.
- AIFF-C `ima4` sound data ending inside a block, CHAN or `wave` chunks, and metadata chunks without
  `-map_metadata -1` for WAV/AIFF/AU outputs.
- `adpcm_yamaha` WAV with a non-default channel mask, and tagged input without `-map_metadata -1`.
- framecrc/framemd5 of decoded FLV audio; stream copy and copy listings of FLV `adpcm_swf`.

## Evidence

`tests/differential/adpcm-ima-qt-swf-yamaha.test.ts` compares the port with the pinned Native binary (macOS arm64,
reference sha256 `1b86106f…`):

- **291 encoded files, byte for byte:** mono/stereo × 0, 1, 2, 64, 65, 4096, 4097 and 9000 samples × adpcm_yamaha WAV
  (8000, 22050, 96000 Hz × default, 32, 512, 8192 blocks), adpcm_ima_qt AIFF-C (8000, 44100, 96000 Hz) and adpcm_swf
  FLV (11025, 22050, 44100 Hz), with and without `-bitexact`; the unused `-block_size` warning for adpcm_ima_qt and
  adpcm_swf; the FLV default codec.
- **61 MOV files** from WAV inputs: mono/stereo × 8000, 44100, 65535 Hz × 1, 2, 64, 65, 5000 samples, with and without
  `-bitexact`, plus `-f mov` with `-map_metadata -1`.
- **144 listings and 9 null runs:** framecrc, framemd5, framehash (default and sha160), md5, hash, crc and streamhash for
  the three encoders, with and without `-bitexact`.
- **30 conversion outputs:** u8 and s24le input, mono WAV input, mono↔stereo, resampling, input `-ss`/`-t`, output
  `-to`, `volume` and `apad` for each encoder.
- **103 decoded outputs:** 15 native files (MOV, AIFF-C, yamaha WAV at two block sizes, FLV at three rates) to
  pcm_s16le WAV (with and without `-bitexact`), s16le, AIFF, f32le, framecrc and framemd5 (not for FLV), and four
  round trips (the port's own files decode like native's).
- **Refusals:** 25 native statuses with message fragments, two MP4 tag failures, 8 explicit encode refusals, `-trellis`
  0 (byte-exact), 17 and -1 (234 like native) and 1 (refused) for each codec and for MOV, and 6 decode refusals. None
  leaves an output file.
- **Launcher runs** (`tools/cli/run.mjs`): four encodes (WAV, AIFF-C, FLV, MOV) and two decodes, whole files.

`tests/unit/adpcm-ima-qt-swf-yamaha.test.ts` covers the geometry of every block size, independent restatements of the
three encoders (state carried over several packets) and decoders (random adpcm_ima_qt blocks with repeated headers,
adpcm_yamaha state across packets, adpcm_swf 2- to 5-bit codes and partial blocks), the step-index and sample-count
errors, a bounded-error round trip, the encode framing and skip samples, the WAV, AIFF-C and MOV headers byte by byte,
reading them back, the FLV flags, muxer routing and refusal statuses, and the decoded frame source (shape, budget,
seek and cancellation refusals).

There is no workerd, Linux or production Cloudflare evidence for these codecs yet.
