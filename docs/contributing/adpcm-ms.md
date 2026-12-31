# adpcm_ms (Microsoft ADPCM) in WAV

`adpcm_ms` is ported in both directions for mono and stereo WAV:

- **Encoding.** `-c:a adpcm_ms` encodes the PCM output path's audio into Microsoft ADPCM blocks. The output is WAV
  (WAVE_FORMAT_ADPCM, tag 0x0002), framecrc, framemd5, framehash, md5, hash, crc, streamhash or null.
- **Decoding.** A WAV file with tag 0x0002 decodes to PCM. The output is raw PCM, WAV, AIFF, AU, framecrc or framemd5.

Both directions port the pinned FFmpeg 9.0.2 `libavcodec/adpcm.c` and `adpcmenc.c` ADPCM_MS paths, with the
`libavcodec/adpcm_data.c` tables. The trellis search is not ported. The WAV side follows `libavformat/riffenc.c`,
`riffdec.c`, `wavenc.c` and `wavdec.c`. Output is byte-exact with the pinned Native reference on the scope below.
Notices: `packages/avcodec/NOTICE-ADPCM-MS`.

The codec reuses the [adpcm_ima_wav encoder](adpcm-ima-wav-encoder.md)'s PCM output plumbing and the
[IMA WAV](ima-wav.md) decode source. This page describes only what is specific to adpcm_ms.

## Pieces

```mermaid
flowchart LR
  subgraph Encode
    PCM[PCM path: decode, filters, -ac, -ar, time selection] -->|s16 frames, as for pcm_s16le| Pack[avformat: encodeImaWavPackets codec adpcm_ms]
    Pack -->|frame_size blocks, padded last frame| Enc[avcodec: createAdpcmMsEncoder]
    Enc --> Pack
    Pack -->|block_align packets, skip samples; extradata| Mux[containers: WAV tag 2 / frame hash / hash / null]
  end
  subgraph Decode
    WAV[containers: openWav tag 2, adpcmMs info] --> Src[avformat: shared ADPCM WAV frame source]
    Src -->|one block_align block| Dec[avcodec: decodeAdpcmMsBlock]
    Dec -->|owned s16p frame| Out[shared decoded audio transform: PCM / WAV / AIFF / AU / framecrc / framemd5]
  end
```

### Codec: `packages/avcodec/src/adpcm-ms.ts`

`adpcm_encode_init`:

- `block_size` must be a power of two. Otherwise the error is `block size must be power of 2`, `AVERROR(EINVAL)`.
- `frame_size = (block_size - 7 * channels) * 2 / channels + 2`. That is 2036 for mono and 1012 for stereo with the
  default 1024.
- `block_align = block_size`.
- `bit_rate = block_align * 8 * sample_rate / frame_size`.
- 32 bytes of extradata: le16 `frame_size`, le16 `wNumCoef` = 7, then for each of the seven predictors
  `AdaptCoeff1 * 4` and `AdaptCoeff2 * 4` as le16.

The non-trellis `adpcm_encode_frame` block:

- Each channel's predictor byte is 0, so the coefficients are 64 and 0.
- Then each channel's le16 `idelta`. It is raised to 16 if lower. It carries over from the previous block and starts
  at zero, as in native's zeroed `priv_data`. Only its low 16 bits are written.
- Then each channel's le16 `sample1`, then each channel's `sample2`. In the interleaved input, the first sample of every
  channel is `sample2` and the second is `sample1`.
- Then one byte per two interleaved samples. The high nibble comes from `status[0]` and the low nibble from
  `status[st]`, so mono packs two consecutive samples and stereo packs left then right.

`adpcm_ms_compress_sample` uses C integer arithmetic throughout:

- The prediction is `(sample1 * coeff1 + sample2 * coeff2) / 64`, truncating.
- The bias is `±idelta / 2`.
- The nibble is `(error + bias) / idelta`, clipped with `av_clip_intp2(…, 3)`.
- The reconstruction is clipped with `av_clip_int16`.
- The next `idelta` is `AdaptationTable[nibble] * idelta >> 8`, with a floor of 16.

`get_nb_samples`, `adpcm_ms_expand_nibble` and the mono/stereo `adpcm_decode_frame` block:

- The decoded bytes are clamped to `block_align`. A block yields `(bytes - 6 * ch) * 2 / ch` samples.
- A predictor index above 6 is `AVERROR_INVALIDDATA`, with native's message `ERROR: block_predictor[n] = v`.
- `idelta`, `sample1` and `sample2` are sign-extended le16 values, so a negative header `idelta` is used once before
  the floor of 16 applies.
- The next `idelta` is clamped to the range 16 to `INT_MAX / 768`. The shift is arithmetic.
- The output starts with `sample2`, then `sample1`, then the expanded nibbles in the encoder's order.
- Output is owned `s16p`. Native uses `s16` for two channels or fewer; the samples are the same.

### WAV muxer: `packages/containers/src/wav-mux.ts`

`ff_put_wav_header` for this codec:

- Tag 0x0002 and `bits_per_sample` 4.
- `bytespersec = sample_rate * block_align / frame_size`.
- `cbSize` 32, followed by the encoder's extradata (`par->extradata` is copied as the riff extradata; IMA writes only
  `wSamplesPerBlock`).
- Above 48 kHz: WAVEFORMATEXTENSIBLE with `cbSize` 54, `wValidBitsPerSample` 4, the channel mask, subformat 2, then
  the extradata.

`WavCodedGeometry.extradata` carries the 32 bytes, and the muxer checks that its first word is `frame_size`. wavenc's
`fact` chunk, the `LIST/INFO ISFT` chunk (unless `-bitexact`) and the per-packet block and timestamp checks are the
same as for adpcm_ima_wav.

### Frame and hash muxers

The extradata reaches the muxers through `ContainerOutputStream.coded.extradata`:

- framecrc writes `#extradata 0: %8d, 0x%08x` (seed-0 Adler-32) first, before `ff_framehash_write_header`.
- framemd5 and framehash write `#extradata 0, %31d, <hex>` after `#hash`, with a fresh digest of the extradata.

These are `framecrc_write_header` and `framehash_print_extradata`. `PacketListing.extradata` formats the line. The
padded last packet's `, S=1` suffix is the same as for adpcm_ima_wav.

### WAV demuxer and decode path

`openWav` accepts tag 2, or WAVEFORMATEXTENSIBLE subformat 2, with 4 bits per sample, one or two channels and
`block_align >= 7 * channels`. It exposes `info.adpcmMs`: block samples, decoded samples, byte rate, fact count and
whether the file has ancillary chunks.

The nominal duration follows wavdec's `sample_count` rules with `bits_per_coded_sample` 4: the fact count is divided by
the channel count when the byte rate says so, and ignored when `data_size * 8 / count / channels > 5`. Otherwise the
duration is `data_size * 8 / (channels * 4)`. `wavAdpcmBlockSamples` gives the per-block sample count for IMA and MS.

`probeImaWav` dispatches tag 2 as well as tag 17. The IMA WAV frame source (`ima-wav-frames.ts`) and command adapter
(`ima-wav-decode.ts`) serve both codecs, and only the block decoder and its sample count differ. Everything else is
shared with [IMA WAV](ima-wav.md):

- native's ten-packets-per-second block grouping
- byte-rate input seeking
- the two-pass count/encode transform
- filters, `-ac`/`-ar`, `-ss`/`-t`/`-to`
- transactional output

Messages say `ADPCM MS` instead of `IMA WAV`.

The decode paths, IMA WAV and ADPCM MS, also accept `-f framemd5` (default md5 listing) next to framecrc. It shares
framecrc's packet rows and refusals (resampled and frame-limited listings).

A partial final block with all its `7 * channels` header bytes decodes `(tail - 6 * ch) * 2 / ch` samples, as native
does.

## Refusals

### Encoding

Muxers that native refuses for this codec fail with native's status before any output exists. Native creates an
empty file first; the port creates nothing.

| Output | Status | Native message |
| --- | --- | --- |
| raw PCM formats (`s16le`, `u8`, …) | 234 | `<fmt> muxer supports only codec <pcm codec> for type audio` |
| `aiff` | 234 | `Could not write header` (no tag) |
| `au`, `ircam` | 234 | `unsupported codec` |
| `sox` | 234 | `invalid codec; use pcm_s32le or pcm_s32be` |
| `rso`, mono or stereo | 183 | `Could not write header`. There is no RSO tag, so `rso_write_header` returns `AVERROR_INVALIDDATA` before its mono check. |

The encoder's own errors come first, as with adpcm_ima_wav:

- `-block_size` not a power of two: 234, `adpcm_ms: block size must be power of 2`.
- An unparsable value: 234.
- An out-of-range value: 222.

These are refused explicitly (`unsupported-command`, exit 1) before any output, although native accepts them:

- `-f w64`
- more than two channels, which native downmixes automatically
- non-canonical or unguessed layouts
- `-frames`
- timestamp-changing or channel-changing filters, and a nonzero first output timestamp
- `-block_size:v`

`-trellis` is refused by the CLI parser for every value, including the default 0 (`Unsupported option: -trellis`,
exit 1). Native runs its trellis search for 1 to 16 and fails with `invalid trellis size` (234) above 16. Neither is
ported.

### Decoding

- WAV files with more than two channels are refused. Native decodes up to six, planar.
- Bits per sample other than 4, and `block_align` below `7 * channels`, are refused.
- A final block shorter than its headers (`Truncated ADPCM MS block header`) is refused during the counting pass,
  before the output opens. Native reads its zero input padding there.
- Ancillary chunks, such as native's own `LIST/INFO` from encoding without `-bitexact`, need `-map_metadata -1`, as for
  IMA WAV.
- Re-encoding ADPCM MS input (`Unsupported ADPCM MS PCM codec: adpcm_ms`) and stream copy are refused.

## Evidence

`tests/differential/adpcm-ms.test.ts` compares the port with the pinned Native binary at test time (macOS arm64,
reference sha256 `1b86106f…`):

- **250 WAV files, compared byte for byte:**
  - mono and stereo
  - 8000, 11025, 44100, 48000 and 96000 Hz (96000 Hz uses the extensible header)
  - 0, 1, 2, 2036 and 9000 samples
  - default, 32, 512, 2048 and 8192 block sizes
  - every third file `-bitexact`
- **108 listings, plus 6 null runs:**
  - muxers: framecrc, framemd5, framehash (default and `-hash sha160`), md5, hash, crc, streamhash and framemd5
    `-hash crc32`
  - with and without `-bitexact`
  - samples: 0, 1, an exact `frame_size` multiple and one sample past it
  - every listing has the `#extradata` line
- **26 WAV and framecrc files after conversion:**
  - u8, s24le, alaw and f32le raw input, and mono WAV input
  - mono to stereo and stereo to mono
  - down- and up-resampling
  - input and output `-ss`/`-t`/`-to`
  - volume, apad and asetnsamples
- **42 decoded outputs of native-encoded files.** Six files: mono/stereo, 8000 to 96000 Hz, default, 32, 256 and
  8192 blocks, including a 1-sample file. Each file is decoded seven ways:
  - pcm_s16le WAV, with and without `-bitexact`
  - s16le
  - framemd5, with and without `-bitexact`
  - framecrc
  - f32le
- **A round trip:** the port's own encoding matches native's file, and decoding it matches native's decode, padding
  included.
- **3 input-seek, duration and filter decodes.**
- **4 partial final blocks:** stereo tails of 14 and 41 bytes, mono tails of 7 and 100 bytes.
- **2 IMA WAV framemd5 decodes**, with and without `-bitexact`, for the shared decode path.
- **16 refusals** with native's exit status and message fragment. None leaves an output file.
- **Explicit refusals:**
  - 6 native-accepted encode paths
  - four `-trellis` values
  - re-encoding
  - tagged input
  - a truncated final block
  - the unused `-block_size` warning
- **4 launcher runs** (`tools/cli/run.mjs`): three encodes and one decode. The whole files match.

`tests/unit/adpcm-ms.test.ts` covers:

- the geometry and extradata of every power-of-two block size. The extradata bytes are checked against the reference
  file's header.
- an independent restatement of the encoder, from the C text, over four consecutive blocks so `idelta` carries over
- an independent restatement of the decoder over 80 random blocks, including every predictor, negative and maximal
  `idelta` headers and the `INT_MAX / 768` ceiling
- an encode/decode round trip with bounded error
- ownership, frame shape, budget and cancellation
- predictor and truncated-header refusals
- `block_align` clamping
- frame regrouping, padding and skip samples
- planner statuses
- the WAV header fields (WAVEFORMATEX, extensible) and refused extradata/geometry
- reading the file back, with the wavdec duration rule checked against the pinned ffprobe
- probe dispatch
- refused WAV inputs
- the `#extradata` lines
- registry routing and refusals

There is no workerd, Linux or production Cloudflare evidence for adpcm_ms yet.
