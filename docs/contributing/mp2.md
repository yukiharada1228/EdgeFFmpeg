# MP1/MP2 (MPEG audio Layer I/II) decoders

MPEG audio Layer I and Layer II input is now demuxed, decoded and stream
copied in TypeScript on the pinned FFmpeg 9.0.2 model. It extends the merged
[MP3](mp3.md) demuxer and decoder. Native is not executed at runtime and there
is no fallback.

## Decoder selection (probed on the reference)

All six `mpegaudiodec_template.c` decoders (`mp1`, `mp1float`, `mp2`,
`mp2float`, `mp3`, `mp3float`) decode every layer. The only thing that changes
the output is float versus fixed arithmetic. `Mp3Decoder` is therefore one
context for all three layers, with `arithmetic: 'float' | 'fixed'`.

- **Default decoder.** The ffmpeg CLI picks `avcodec_find_decoder(codec_id)`,
  the first registered decoder for the id. In `allcodecs.c`, `ff_mp1_decoder`
  and `ff_mp2_decoder` (fixed point, `s16p`) come before their float variants,
  while `mp3float` comes before `mp3`. So a Layer II file decodes with the
  fixed `mp2` decoder by default (`-v verbose` shows `dec:mp2` and an `s16p`
  graph input), and a Layer I file with `mp1`.
- **Issue #41.** The issue called `mp2float` the default. That holds only
  for ffprobe, which reports `sample_fmt=fltp` because stream probing opens
  `mp3float` before the parser changes the codec id. This implementation
  follows the CLI.
- **`-c:a`.** An input `-c:a mp1|mp1float|mp2|mp2float|mp3|mp3float` selects
  the arithmetic for any layer, as it does on the reference. For example,
  `-c:a mp3float` on an `.mp2` file equals `-c:a mp2float`.

## Decoder (`@edge-ffmpeg/avcodec`, `src/mp3/layer12.ts`)

- `decodeLayer1` is `mp_decode_layer1`. It reads 4-bit allocations and 6-bit
  scale factors, applies the joint-stereo bound `(mode_ext + 1) * 4` with
  shared allocations and samples above it, and computes 12 sub-band rows.
- `decodeLayer2` is `mp_decode_layer2`:
  - `ff_mpa_l2_select_table` chooses one of the five `ff_mpa_alloc_tables` and
    its `sblimit`.
  - The bound is clamped to `sblimit`.
  - scfsi codes 0–3 select the scale factors.
  - Grouped 3/5/9-step triples unpack through `ff_division_tabs` below the
    bound, and through `%`/`/` above it, as in the reference.
  - The `handle_crc` section length is the bit count after the allocation and
    scfsi fields.
- `l1_unscale` and `l2_unscale_group` are literal ports. The difference
  between the builds is `scale_factor_mult`:
  - **Fixed** uses `MULL(norm, FIXR(c), 23)`.
  - **Float** uses `FIXR(c)` as a binary32 constant, multiplies by the integer
    `norm` in binary32 and truncates the product to int32. This differs from
    the fixed values in low bits.
  - `scale_factor_mult2` is `FIXR_OLD` in both builds.
- In the float decoder the integer sub-band values are stored into the float
  `sb_samples` (binary32 rounding). The existing synthesis (`dct32` plus the
  NEON or `-cpuflags 0` C window, or the fixed window with dither) produces the
  PCM. Layer I gives 384 samples and Layer II 1152 per frame.
  Layer I/II do not touch the Layer III bit reservoir.

The decoder refuses:

- CRC mismatches. Native logs them and decodes on. Layer I CRC uses the
  reference's fixed 128/256-bit section, so joint-stereo Layer I frames carry
  a CRC only as the reference checks it.
- Free format (bitrate index 0).

## Demuxer (`@edge-ffmpeg/containers`, `src/mp3.ts`)

`openMp3` now accepts Layer I and II frames:

- `info.codec` is the mpegaudio parser's header-based codec id (`mp1`, `mp2`
  or `mp3`).
- Packet durations are 384 (Layer I), 1152 (Layer II) or 576/1152 (Layer III)
  samples in the 1/14112000 time base.
- `mp3_parse_vbr_tags` stays Layer III only. Layer I/II duration and bit rate
  come from the constant frame bit rate and the file size.
- Junk detection looks for later frames of the stream's own layer. A layer
  change within a stream is refused as a parameter change.

## Stream copy (`@edge-ffmpeg/avformat`, `src/mp3-copy.ts`)

`-c copy` (or `-c:a`/`-acodec copy`) of any accepted MPEG audio input writes
`-f framecrc` or `-f framemd5` through `muxMpegAudioCopyListing`:

- The header carries `#tb 0: 1/14112000`, `#codec_id` `mp1`/`mp2`/`mp3`, the
  sample rate and the channel layout.
- Timestamps are offset by the input start time (fftools `ts_offset` without
  `-copyts`).
- Layer III packets carry the `Skip Samples` side data (le32 skip, le32
  discard, two zero bytes) on the packets the demuxer marks.
- `-frames:a`, `-bitexact`, `-map 0:a` and `-map_metadata` are accepted.

The copy path refuses, before any output is opened:

- Other output formats, including WAV and the mp2 muxer, which are not
  implemented. `.mp3`/`-f mp3` outputs go to the [mp3 muxer](mp3-muxer.md),
  which refuses MP1/MP2 streams with Native's `Invalid audio stream` failure.
- Time selection, filters and global options.

## CLI

An undeclared input is still probed with `mp3_read_probe`. A probe score of
`AVPROBE_SCORE_RETRY` (25) or less is refused as before. Short Layer II files
with fewer than 7 frames in the probe window can score exactly 25; Native
accepts them at end of file. Decoded outputs are the shared decoded-audio
family: WAV/raw/AIFF/AU/framecrc, plus framemd5, now enabled for all MPEG audio
layers. Float decoders converting to 16-bit outputs use the modelled
swresample profile, and the fixed decoders' `s16p` uses the reference C
conversions.

## Evidence

`tests/differential/mp2.test.ts` (8 tests) runs the pinned reference at test
time:

| test | checks |
| --- | --- |
| tables (float, fixed) | `tools/differential-runner/mp2/{float,fixed}-oracle.c` compiles the pinned `mpegaudiodec_float.c`/`mpegaudiodec_fixed.c` (with the template) against the static libavcodec. Its `scale_factor_mult`, `scale_factor_mult2`, modshift, division tables, quantizer tables, walked allocation tables, 504 table selections, 3,072 `l2_unscale_group` and 31,680 `l1_unscale` results equal the TypeScript values |
| decoder | 28 fixtures × {mp1float/mp2float NEON, `-cpuflags 0`, mp1/mp2} = 84 untrimmed byte comparisons |
| demuxer | 28 × 20 ffprobe format/stream fields and every packet (pts, duration, size, position, no side data) |
| CLI | 28 fixtures × 23 variants = 644 complete commands: default and forced decoders (including `mp3`/`mp3float` on Layer I/II), NEON and `-cpuflags 0`, WAV with and without `-bitexact`, f32 WAV, raw f32le/s16le/s32le/u8, framecrc, framemd5, `-frames:a 3`, AIFF, AU, and stream copy to framecrc/framemd5 (`-bitexact`, `-frames:a 2`, declared `-f mp3`) |
| Layer III copy | the 31 mp3-suite files × {copy framecrc, copy framemd5, copy framecrc `-bitexact`, decoded framemd5}, skip/discard side data included |
| launcher | 6 Node launcher commands, undeclared and `-f mp3` |
| refusals | damaged Layer II CRC, copy to `.mp2`/`.wav`, copy with `-t`, `-af`: no output, while native proceeds |

`tests/unit/mp2.test.ts` (10 tests) needs no native binaries:

- Naive BigInt/binary32 restatements of the scale-factor, division and unscale
  arithmetic.
- The allocation table walk and the ISO 11172-3 table selection.
- Per-fixture digests of untrimmed decoder output, the default WAV and the
  copy framecrc, recorded from the reference in
  `tests/fixtures/mp2/manifest.json`.
- The copy listing format and the refusals.

Fixtures: see `tests/fixtures/mp2/README.md`. The reference has no Layer I
encoder, and its mp2 encoders write only mono or plain stereo. So the Layer I
files and the joint-stereo, intensity, dual-channel and CRC-protected Layer II
files are constructed bit by bit from a seeded generator. No FATE Layer I
sample is present under `upstream/` (the FATE suite is not vendored).

Evidence comes from the current darwin-arm64 host only. The following remain
unfinished:

- Stream copy into the mp2 muxer. The mp2/mp2fixed encoders and the mp2
  muxer for PCM input are in [mp2 encoder](mp2-encoder.md).
- Stream copy into other containers.
- Free format and CRC concealment.
- Seeking and time selection, filters, the Workers runtime suite and Linux
  reference parity.
