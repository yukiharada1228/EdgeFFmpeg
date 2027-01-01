# FFV1 lossless video codec

`ffv1` is FFmpeg's lossless intra/inter-context video codec. The encoder and decoder are adapted from pinned FFmpeg 9.0.2 `libavcodec/ffv1enc.c`, `ffv1enc_template.c`, `ffv1dec.c`, `ffv1dec_template.c`, `ffv1.c`, `ffv1_parse.c`, `rangecoder.c` and the FFV1 Golomb-Rice paths of `put_golomb.h` / `golomb.h` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avcodec/NOTICE-FFV1`; the module is `packages/avcodec/src/ffv1/`.

## API

- `createFfv1Encoder({width, height, pixelFormat, level?, coder?, context?, gopSize?, slices?, sliceCrc?, qtable?, strict?, maxFrameBytes, maxPacketBytes})` returns `{version, microVersion, coder, sliceCount, numHSlices, numVSlices, sliceCrc, extradata, encode(frame, {sampleAspectRatio?, signal?})}`. `extradata` is the global header (Matroska `CodecPrivate`, AVI `strf` tail) for versions 2+, `null` for 0/1. `encode` returns `{data, keyFrame}`.
- `createFfv1Decoder({width, height, extradata?, bitsPerRawSample?, maxFrameBytes, maxPacketBytes})` returns `{version, microVersion, decode(data, {signal?})}`; frames are tight planes with `keyFrame` and the version 3 slice-header `sampleAspectRatio`.

Both check `AbortSignal` per row and enforce the frame/packet budgets before allocating.

## Option semantics (ported literally)

| Option | Native name | Values | Notes |
|---|---|---|---|
| `level` | `-level` | default `FF_LEVEL_UNKNOWN` (-99) | 0..4 force the version; a lower level than required fails with `Version %d needed for requested features but %d requested` (EINVAL) |
| `coder` | `-coder` | `0` rice, `1`/`2` `range_tab`, `-2` `range_def` | `1` maps to the custom `ver2_state` table like `encode_init_internal`; `-1` is refused |
| `context` | `-context` | 0/1 | selects quant table set 0 (3 inputs) or 1 (5 inputs, ring of 3 rows) |
| `gopSize` | `-g` | default 12 (ffmpeg CLI) | keyframe when `picture_number % gop == 0` or `gop == 0`; `gop < 2` sets the extradata intra flag |
| `slices` | `-slices` | 0 = automatic | `ff_ffv1_encode_determine_slices`, including the `ff_need_new_slices` skip; failures report `Unsupported number %d of slices requested…` (ENOSYS) |
| `sliceCrc` | `-slicecrc` | -1 auto, 0, 1 | `1` forces version 3; `2` needs version 4 and is refused |
| `qtable` | `-qtable` | -1, 0 (`8bit`), 1 (`greater8bit`), 2 | upstream quirk kept: `1` selects `quant11`, `0`/`2` select `quant9_10bit` |
| `strict` | `-strict` | default 0 | versions 2 and 4 need `-2`; otherwise `Version 2 or 4 needed … experimental and not enabled` (INVALIDDATA) |

Version selection follows `ff_ffv1_encode_init`: `slices > 1` or an unspecified level with more than 720×576 pixels requests version 2, which becomes 3 unless the level says otherwise; with no level the default is version 3 (micro version 4) with slice CRCs.

## Bitstream

Range coding uses `ff_build_rac_states(0.05·2³², 248)` tables (BigInt, computed once), `put_symbol`/`get_symbol` with the 32-state context layout and `ff_rac_terminate`. Golomb-Rice mode ports `put_vlc_symbol`/`get_vlc_symbol`, `update_vlc_state`, the run mode with `ff_log2_run`, and the non-cached `get_ur_golomb` reader. The packed RGB32 path applies the version ≤3 RCT (`b-=g; r-=g; g+=(b+r)>>2; +offset`) at 9 bits per plane. Slices are assembled with the 24-bit size trailer and the `AV_CRC_32_IEEE` LE32 CRC, and version 3 decoders locate slices from the packet end.

## CLI

Declared `-f rawvideo` input with `-c:v ffv1` writes `-f framecrc` (including `#extradata` and `F=0x0` for non-key packets) or `-f rawvideo` (the concatenated packet stream). Planar `gbrp` input (or `-pix_fmt gbrp`) is auto-selected to `bgr0` like Native. Encoder initialization failures reproduce Native exit statuses (`234`, `183`, `178`) before any file is opened.

## Refused forms

- Versions ≥4 (`-level 4`, `-slicecrc 2`), remap options, >8-bit, float, YA8, Bayer and any other pixel format.
- Two-pass: `-pass`, `-flags +pass1/+pass2`, `-passlogfile`, stats files.
- Pixel-format conversion other than gbrp→bgr0, negative GOP, zero selected frames, rates needing stream-info probing (<5 or ≥101 fps).
- Matroska, AVI and NUT output (no muxers yet) and any decode CLI path (no demuxers yet).
- Damaged bitstreams raise `Ffv1DataError`; out-of-scope streams raise `Ffv1UnsupportedError`.

## Evidence

- `tests/unit/ffv1.test.ts` — naive restatements (bitwise CRC, Golomb-Rice bit strings, fold/median, slice coordinates), range-coder round trips, the recorded Native default extradata, lossless round trips for every format and option profile, refusals, budgets and cancellation, and pre-I/O CLI refusals.
- `tests/differential/ffv1.test.ts` — extradata, packet bytes and key flags against Native for 18 option profiles × 7 formats × 2 geometries, edge and 720p geometries, the same streams inside Native Matroska and AVI, Native-produced Matroska decoded to rawvideo and framemd5, init-error messages, and explicit refusals of out-of-scope Native streams.
- `tests/differential/ffv1-cli.test.ts` — CLI framecrc/rawvideo output byte-exact with Native, exit statuses of init failures and refusals before media open.
