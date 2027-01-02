# Hash muxers (md5, hash, crc, streamhash, framemd5, framehash) and null

These are output-only muxers, ported at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`:

- Whole-stream digests from `libavformat/hashenc.c` and `crcenc.c`.
- Per-frame listings from `hashenc.c` and `framehash.c`.
- The discarding muxer from `nullenc.c`.

Each one has its own line in the container registry (`packages/containers/src/registry.ts`). The code lives in three files:

- `packages/containers/src/hash/hash-mux.ts`: the whole-stream digests, `framemd5`, `framehash` and `-hash` resolution.
- `packages/containers/src/hash/null-mux.ts`: `null`.
- `packages/containers/src/hash/digests.ts`: the digests.

`framemd5` and `framehash` reuse the framecrc writer in `packages/containers/src/framecrc.ts` through its `PacketListing` hook. The hook supplies the extra header lines and the row checksum. Packet regrouping, timestamps and the `ff_framehash_write_header` lines are shared with framecrc. Notice: `packages/containers/NOTICE-HASH`.

## Scope

| `-f` | Output | Default `-hash` |
|---|---|---|
| `md5` | `MD5=<hex>\n` | md5 |
| `hash` | `SHA256=<hex>\n` | sha256 |
| `crc` | `CRC=0x%08x\n` (adler32 seeded with 1) | none (no option) |
| `streamhash` | `0,a,SHA256=<hex>\n` | sha256 |
| `framemd5` | per-packet listing, `#hash: MD5` | md5 |
| `framehash` | per-packet listing, `#hash: SHA256` | sha256 |
| `null` | nothing; the URL is never opened | none (no option) |

All seven muxers:

- Take the single PCM output stream: every implemented PCM codec (all 20 in `PcmCodec`) and `-c copy`. The default codec is `pcm_s16le`; for `null`, native's `AV_NE(PCM_S16BE, PCM_S16LE)` is little-endian on the supported hosts.
- Work with `-af` filters (including asetpts), `-t`, `-ss` and `-frames:a`, as every PCM output does.

### framemd5 / framehash listing

The listing is written in this order:

1. `#format: frame checksums`, `#version: 2` and `#hash: <av_hash_get_name>`. The name is canonical: `MD5`, `SHA160`, `SHA224`, `SHA256`, `CRC32` or `adler32`.
2. No `#extradata` line, because PCM has no extradata.
3. The `ff_framehash_write_header` lines:
   - `#software: Lavf63.1.102`, left out under `-bitexact` or `-fflags +bitexact`.
   - `#tb 0: 1/<rate>`, `#media_type 0: audio`, `#codec_id 0: <codec>`, `#sample_rate 0: <rate>` and `#channel_layout_name 0: <layout>`.
4. The column line `#stream#, dts,        pts, duration,     size, hash`.
5. One row per Native packet: `%d, %10"PRId64", %10"PRId64", %8"PRId64", %8d, <hex>`. Each row starts a fresh digest (`av_hash_init`) over the packet payload.

The rows differ from framecrc's in three ways:

- There is no `0x` prefix.
- There is no `F=` flag suffix.
- PCM packets carry no side data, so they have no `, S=` suffix. adpcm_ima_wav's padded last packet carries skip-samples side data: framehash then appends `, S=1` and `, %8zu, <hex>` (a fresh digest of the ten side-data bytes), and framecrc appends `, S=1, Skip Samples, 10, 0x%08x` (seed-0 Adler-32). The suffix is only written for `format_version` 2. See [adpcm_ima_wav encoder](adpcm-ima-wav-encoder.md).
- mp2 packets (mp2/mp2fixed encoders) start at pts/dts -481, vary in size, and carry the same skip-samples suffix on a padded last packet whose duration min(n + 481, 1152) leaves a discard. See [mp2 encoder](mp2-encoder.md).
- adpcm_ms has codec extradata, so its listings carry `#extradata 0, %31d, <hex>` after `#hash` (framecrc: `#extradata 0: %8d, 0x%08x` before `#software`). See [adpcm_ms](adpcm-ms.md).
- pcm_bluray's padded last packet carries the same skip-samples side data as adpcm_ima_wav's; pcm_dvd's short last packet carries none. Planar PCM packets are regrouped by channel per Native packet before they are hashed, and md5/hash/crc/streamhash refuse the planar codecs. See [pcm_dvd, pcm_bluray and planar PCM](pcm-dvd-bluray-planar.md).

Packet boundaries and timestamps come from the PCM framing plan that framecrc uses. This includes packet schedules, clocked and padding sections, and for asetpts output the AVFMT_TS_NONSTRICT handling in `retimed-output.ts`. `retimedOutputMode` maps `framemd5` and `framehash` to the framecrc mode and `null` to the timestamp-free mode.

### -hash

`packages/cli` accepts `-hash` as an output option. Resolution follows `av_hash_alloc`:

- Names are matched with `av_strcasecmp`, which folds ASCII only, so `SHA256` and `Md5` work but U+212A does not.
- The last `-hash` wins. Exception: the CLI parser checks every `-hash` token, so an unported value (row below) is refused even when a later `-hash` replaces it. Native keeps only the last value, so `-hash murmur3 -hash md5` succeeds there.

The muxers that take it are `md5`, `hash`, `streamhash`, `framemd5` and `framehash`.

| Value | Edge | Native |
|---|---|---|
| `md5`, `sha160`, `sha224`, `sha256`, `crc32`, `adler32` | byte-identical output | output |
| `murmur3`, `ripemd128/160/256/320`, `sha384`, `sha512`, `sha512/224`, `sha512/256` | refused by the CLI parser before any backend: `invalid-arguments`, exit 1, `Unsupported -hash algorithm: <value> (implemented: ...)` | output |
| any other name (`foo`, empty) | refused in `validate` before the output exists: `invalid-arguments`, exit 234 | exit 234 (`write_header` EINVAL), leaving an empty file |
| `-hash` on `crc`, `null`, `framecrc`, `wav`, ... | `Unsupported output option: -hash` | silently ignored |

If a caller skips the CLI and passes an unported native digest name straight to the backend, `validate` refuses it as `unsupported-command`.

### null

`null` is `AVFMT_NOFILE | AVFMT_NOTIMESTAMPS`. `ffmpeg_mux_init.c` skips both `assert_file_overwrite` and `avio_open2` for it, and the descriptor's `noFile: true` mirrors that. In the PCM backend:

- The output URL is never path-checked, so `-`, `/dev/null`, relative paths and missing directories are accepted.
- The URL is never compared with the input, never passed to `outputExists`, and never opened.
- `-y` and `-n` are not consulted, even when both are given (native exit 0).
- The packets are still decoded, filtered, encoded and drained, so those refusals and errors still surface.
- `muxer.write` gets a handle that rejects any write.
- `ExecResult.outputs` is empty.

## Evidence (macOS arm64 reference, `.build/reference/ffmpeg`)

`tests/differential/frame-hash-muxers.test.ts`:

- 720 byte-for-byte listings. The matrix is 20 PCM codecs × channels {1, 2, 6} × rates {8000, 44100} × lengths {0, 1, 4097} samples × {framemd5, framehash}. Codecs alternate with and without `-bitexact`.
- 30 listings from 15 profiles × 2 muxers. The profiles are:
  - `-cpuflags 0 -af volume=0.5`, and fixed-precision volume to `pcm_f32be`
  - `-t 0.05`, `-frames:a 3` and `-ss 0.01 -t 0.1`
  - two asetpts chains
  - WAV `-c copy` with and without `-t`, and WAV decode
  - raw `-c copy` of five codecs
- 100 `-hash` files. Each of 10 values (six digests plus four case variants) is run on md5, hash, streamhash, framemd5 and framehash, at 0 and 4097 samples. Every run also passes an earlier `-hash sha224`, to check that the last value wins.
- 40 refusals:
  - Five unported digests × five muxers. Native succeeds; Edge exits 1 and creates no file.
  - Three unknown names × five muxers. Both exit 234; native leaves an empty file and Edge creates none.
- 23 null and refusal checks:
  - 14 null runs whose Edge exit code equals native's (0). They cover `-`, `/dev/null`, a missing directory, an existing file with `-n` and with no flag, `-y -n`, output equal to the input, an empty input, `pcm_f64be`, volume, `-t`/`-frames:a`, asetpts, and WAV copy and decode. No file in the directory changes on either side.
  - Nine refusals with `unsupported-command` and nothing written: FLAC decode, FLAC copy and rawvideo input to `null`, `framemd5` and `framehash`.

`tests/differential/hash-muxers.test.ts` (updated):

- The refusal test now expects `-hash sha256` to match native byte for byte on md5, hash and streamhash.
- `-hash murmur3` is refused with the new CLI message.
- `-hash` on `crc` is still refused.

`tests/workers/frame-hash-r2.test.ts` runs on workerd (Miniflare) with R2 input and staged R2 output, comparing against native:

- framemd5 and framehash (default, `-bitexact`, `-hash crc32 -t`, `-hash SHA160 -frames:a` to mulaw), `streamhash -hash adler32` and `md5 -hash sha224`.
- `null` with `-n` to `-`, `/dev/null`, an R2 output path and the input path. Each run leaves no R2 object and no staging key, makes no `outputExists` call and opens no output.
- `-hash` refusals for murmur3, `sha512/256` and an unknown name, with no output and no staging.

`tests/unit/frame-hash-muxers.test.ts` covers:

- The listing compared against an independent restatement (node:crypto, zlib CRC-32 and naive adler32) for all six digests, with and without bitexact.
- Regrouping of irregular chunks to the planned boundaries, with the framecrc output unchanged.
- An empty stream, and non-key rows that carry no flag suffix.
- Descriptors, `-hash` resolution and refusals, and `classifyDigestName` with its ASCII-only folding.
- `muxNull` draining, abort and cancellation.
- `retimedOutputMode`.
- CLI parsing.
- Backend runs proving that `null` never calls `outputExists` or `openWrite`.

`tests/unit/hash-digests.test.ts` covers the earlier digest vectors, plus `-hash` resolution and refusals for the whole-stream muxers.

## Unsupported

- The `-hash` values in the table above, and `-hash` on muxers without the option.
- `-format_version`, an unsupported option. Native accepts 1 and 2, but for PCM the only visible difference is the `#version:` line.
- Video input to any of these muxers. The raw-video, image and H.264 paths refuse the format; native's `null` takes `wrapped_avframe` and its frame hashers take `rawvideo`.
- FLAC, IMA WAV and MP4 inputs. Their dispatchers do not iterate the registry and refuse these formats.
- Multiple streams. `streamhash` prints only stream 0, the only stream the PCM path has.
- Native progress and statistics output for `null`, which is often used as a benchmark sink.

## Side effect

The registry's supported-output listing now also names `framehash`, `framemd5` and `null`, unordered and by name. That listing appears in the generic `Output requires ... or an explicit raw PCM format` refusal. `tests/unit/hash-digests.test.ts` and `tests/unit/frame-hash-muxers.test.ts` assert only the relative order of their entries.
