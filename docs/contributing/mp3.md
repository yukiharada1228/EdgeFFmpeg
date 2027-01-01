# MP3 demuxer and Layer III decoders

MP3 input is now demuxed and decoded in TypeScript on the pinned FFmpeg 9.0.2
model. `mp3float`, the default decoder, produces `fltp`. `mp3`, the fixed-point
decoder selected by an input `-c:a mp3`, produces `s16p`. The scope covers
MPEG-1, MPEG-2 and MPEG-2.5 Layer III: mono, stereo, dual channel, joint stereo
with M/S and intensity stereo, long/start/stop/short/mixed blocks, CBR, VBR and
ABR, with or without the bit reservoir, and CRC-protected frames. Native is not
executed at runtime and there is no fallback.

## Decoder (`@edge-ffmpeg/avcodec`, `src/mp3/`)

`Mp3Decoder` is a port of `mpegaudiodec_template.c` (Layer III only) with
`mpegaudiodsp_template.c`, `dct32_template.c` and the safe `get_bits.h`
reader. It keeps the reference's bit-reservoir buffering: `last_buf`,
`extrasize`, the old and new backstep rules, and the Huffman "overread" rewind.
`decode(packet)` returns owned planar samples, one packet per frame.

- **Float path.** It follows the object code of the darwin-arm64 reference.
  Where clang contracts a multiply and add into one instruction (FMADD/FMSUB or
  FMLA), `fmaf` (binary32, one rounding) is used: the IMDCT window
  multiply-adds, the vectorized antialias butterflies and every synthesis
  window tap. All other operations round alone. The default synthesis window
  models `ff_mpadsp_apply_window_float_neon`, which interleaves the two halves
  of each tap. `-cpuflags 0` (`scalar: true`) selects the compiled C order. The
  two profiles differ in the low bits of nearly every sample.
- **Fixed path.** It wraps SUINT arithmetic, uses 64-bit `MULH`/`MULL`, and
  carries the window's rounding residue as the dither state. The NEON and C
  fixed windows give identical results.
- **Tables.** `table_4_3`, `expval`, the IMDCT and synthesis windows and the LSF
  intensity table are computed at first use. For every argument used, the
  JavaScript `cbrt`/`sin`/`cos`/`exp2` results equal the reference-host libm
  (`reference-libm.ts`), so no per-argument corrections are needed.

The same context decodes Layer I and Layer II frames (the mp1/mp2
instantiations). See [MP1/MP2](mp2.md).

The decoder refuses:

- Free-format bitrates and packets too short for a header.
- CRC mismatches. Native logs these and keeps decoding; this decoder has no
  error concealment.
- Invalid `big_values` and block type 0 in a block split.

The 8 kHz switch-point case and both backstep warnings continue as they do in
native.

## Demuxer (`@edge-ffmpeg/containers`, `src/mp3.ts`)

`openMp3` follows `mp3dec.c` with the generic demuxer code around it:

- **Tags.** Consecutive ID3v2 tags are parsed: ID3v2.2/2.3/2.4 text, TXXX,
  COMM and TCON genre frames; tag- and frame-level unsynchronisation; extended
  headers; v2.4 size repair. The conversion tables, date merge and
  `AVDictionary` overwrite order are native's. When there is no ID3v2
  metadata, the ID3v1 tail is read instead. Dictionary keys and values keep
  native's C-string bytes: ID3v1 fields and ID3v2 encoding-3 text are copied
  unconverted (Latin-1 ID3v1 titles included), and key matching folds ASCII
  case only, like `av_strcasecmp`. `info.tagBytes`/`info.streamTagBytes` hold
  those exact bytes; `info.tags`/`info.streamTags` are their UTF-8 text view,
  where invalid sequences read as U+FFFD.
- **VBR headers.** The Xing/Info header supplies frames, bytes, the LAME
  encoder delay/padding (`start_skip_samples`, `first/last_discard_sample`,
  `start_time`) and ReplayGain, plus the `encoder` tag when the tag CRC
  matches. VBRI is read too. It then resynchronizes over up to 64 KiB.
- **Packets.** Packets follow the parser: one frame per packet, with pts in
  the 1/14112000 time base and skip/discard side data on the same packets as
  native. A truncated final frame is still emitted. An ID3v1 or APE tail ends
  the stream.
- **Probe fields.** `info` carries the ffprobe `-show_format` and
  `-show_streams` fields: start/duration in both time bases, stream bit rate
  (Xing VBR value or constant frame rate), file-size format bit rate, probe
  score and tags. The duration is estimated from the bit rate when there is no
  header.

`probeMp3` is `mp3_read_probe`, with the ID3v2 skipping and extension floor of
`av_probe_input_format3` and the growing probe buffer.

The demuxer refuses:

- ID3v2 APIC/PIC, CHAP/CTOC, PRIV, USLT and compressed frames.
- ID3 ReplayGain tags.
- Junk between frames.
- Sample-rate, layer, version or channel-count changes within the stream.
- A stream without two consecutive frames.

It does not report a stream bit rate for VBR files without a Xing header.
Native averages parser headers over its probing window there, and that value
is not reproduced.

## CLI (`@edge-ffmpeg/avformat`)

An input with `-f mp3`, or an undeclared input, goes to `executeMp3Decode`. An
undeclared input is probed when it starts with ID3v2, starts with a frame sync
or has an mp2/mp3/m2a/mpa extension, and is accepted when the probe score
exceeds `AVPROBE_SCORE_RETRY`. A weaker match is refused and asks for
`-f mp3`, unless a registered audio container probe (WAV, AIFF, AU, ...)
claims the bytes by content. Native's higher score for that container wins,
so a WAV named `.mp3` whose PCM happens to contain a frame sync decodes as
WAV. The extension fallback of that container probe is not consulted.

Frames come from `decodeMp3AudioFrames`, a `DecodedAudioSource`. It applies
`skip_samples` and `discard_padding` as `libavcodec/decode.c` does, and timestamps
start at zero as native's start-time offset makes them. The shared
decoded-audio passes count the samples and then encode them. Supported outputs
are raw PCM, WAV, AIFF, AU and framecrc, with any PCM codec the muxer accepts,
plus `-frames:a`, `-bitexact` and `-map_metadata`.

For `mp3float` to any 16-bit target, each whole frame is converted before it
can be split. The conversion models `swri_audio_convert` on the reference:

- The first `len & ~15` samples go through NEON. Stereo uses FCVTZS #31 then
  SRI #16, which floors. Mono uses SQRSHRN, which rounds.
- The remaining samples, and every sample under `-cpuflags 0`, use the C
  `lrintf` conversion.

Other targets use the existing scalar converters, which are the reference C
conversions.

The CLI refuses, before opening any output:

- ID3 metadata into WAV/AIFF/AU without `-map_metadata -1`.
- Input or output `-ss`/`-t`/`-to`.
- `-af`, `-ac` and `-ar`.
- `-cpuflags` values other than 0.
- Decoders other than the mpegaudio family (`mp1`, `mp1float`, `mp2`,
  `mp2float`, `mp3`, `mp3float`), including `mp3adu` and `mp3on4`.

Stream copy (`-c copy`) to `-f framecrc`/`-f framemd5` is described in
[MP1/MP2](mp2.md). It covers Layer III packets with their skip/discard side
data.

## Evidence

`tests/differential/mp3.test.ts` (9 tests) runs the pinned reference at test time:

| test | checks |
| --- | --- |
| tables | 84,344 table values from `tools/differential-runner/mp3/oracle.c`, which links the pinned static libavcodec (`build-oracle.mjs mp3`) |
| DSP kernels | 600 random cases through the library's exported `ff_dct32_*`, `ff_imdct36_blocks_*`, `ff_mpadsp_apply_window_*` and their `_neon` variants, float and fixed, including buffer and dither state |
| decoder | 30 fixtures × {mp3float NEON, mp3float `-cpuflags 0`, mp3} = 90 untrimmed byte comparisons with `-flags2 +skip_manual` |
| demuxer | 30 × 21 ffprobe format/stream/tag fields and all 435 packets (pts, duration, size, position, skip/discard side data) |
| CLI | 540 complete commands (30 fixtures × 18 variants: WAV with and without `-bitexact`, f32 WAV, f32le/s16le/s32le/s16be/u8/alaw raw, framecrc, `-frames:a 3`, AIFF, AU; both decoders; default and `-cpuflags 0`) compared byte for byte with the native command's file |
| launcher | 6 Node launcher (`tools/cli/run.mjs`) commands, undeclared and `-f mp3` |
| refusals | stream copy to WAV, damaged CRC and tagged WAV output refused with no output file, while native proceeds |

`tests/unit/mp3.test.ts` (16 tests) needs no native binaries:

- `fmaf` and `MULH`/`MULL` against exact BigInt restatements.
- All 3,024 valid header combinations, plus the invalid and free-format ones,
  against independent frame-size rules.
- List-order Huffman codes, decoded from random streams.
- Naive fused restatements of the C and NEON synthesis windows, and the
  float→s16 profiles.
- Untrimmed decoder output and default CLI WAV output for every fixture,
  against native digests recorded in `tests/fixtures/mp3/manifest.json`.
- Tag, VBRI, LAME, APE and packet side-data behaviour.
- Demuxer and CLI refusals, with no output created.

The fixtures are generated from synthetic signals; see
`tests/fixtures/mp3/README.md`. Evidence comes from the current darwin-arm64
host only. Seeking and time selection, filters, channel and rate conversion,
ID3 metadata output, `-f ffmetadata`, mp3adu/mp3on4, error
concealment, the Workers runtime suite and Linux reference parity remain
unfinished.
