# ffprobe entry point

`FFprobe` (exported from `@edge-ffmpeg/avformat`) reproduces Native `ffprobe -show_streams` / `-show_format` output byte for byte for a scoped set of inputs. It is adapted from pinned FFmpeg 9.0.2 `fftools/ffprobe.c`, `fftools/textformat/` and the demuxer code listed in `packages/avformat/NOTICE-FFPROBE` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). The sources are in `packages/avformat/src/ffprobe/`.

## API and runtimes

```ts
import {FFprobe} from '@edge-ffmpeg/avformat';
const result = await new FFprobe({filesystem}).exec(['-v', 'error', '-of', 'json', '-show_streams', '-show_format', 'input.wav']);
// result.exitCode, result.stdout (exact bytes), result.stderr (Native text at the requested level), result.error
```

- `filesystem` is any `VirtualFileSystem`; ffprobe only calls `openRead` (and `probeRead` when present). A relative input name resolves against the virtual root, the equivalent of Native's working directory, and is printed exactly as given.
- `maxReadBytes` (default 65536) bounds each `readAt`; it must not exceed the adapter's own read limit. `maxProbeBytes` (default 64 MiB) bounds the total bytes read; exceeding it is a refusal.
- An aborted `signal` resolves with exit status 1, empty stdout and `error.code === 'cancelled'`. Adapter failures outside the reproduced error set resolve with `error.code === 'execution-failed'`.
- Node: `npm run ffprobe -- --root <directory> -- <ffprobe arguments>` (`tools/cli/ffprobe.mjs`) writes the exact stdout bytes and stderr text and exits with the same status. It uses the shared launcher cache.

## Options

| Option | Notes |
|---|---|
| `-show_streams`, `-show_format` | Streams are always printed before the format, as Native does. |
| `-of` / `-print_format` / `-output_format` | `default` (private options `nw`/`noprint_wrappers`, `nk`/`nokey`) and `json` (`c`/`compact`), values `0`/`1`. The name is split with `av_strtok` semantics and resolved after all options are parsed. Unknown names fail like Native (`Unknown output format with name '…'`); the other Native writers (`compact`, `csv`, `flat`, `ini`, `xml`, `mermaid`, `mermaidhtml`) are refused. |
| `-v` / `-loglevel` | Required to be `error`, `fatal`, `panic`, `quiet` or a numeric level up to 16. At `info` and above Native prints a banner, an `av_dump_format` dump and warnings on stderr, which are not reproduced, so those levels are refused. |
| `-hide_banner`, `-nohide_banner` | Accepted (the banner is never printed at the supported levels). |
| `-select_streams` | `N`, `a`, `v`, `s`, `d`, `t`, `V` and `type:N` (decimal without leading zeros). An empty selection prints an empty streams array exactly like Native. Other specifier forms are refused before probing. |
| `-i`, positional input, `--` | One input; a second one fails with Native's message. `-` (stdin) and URL protocols are refused. |
| `-f` | `wav`, `flac`, or a raw PCM demuxer (`s16le`, `s16be`, `u8`, `s8`, `s24le/be`, `u24le/be`, `s32le/be`, `u32le/be`, `u16le/be`, `f32le/be`, `f64le/be`, `alaw`, `mulaw`). A forced format has `probe_score=0`. |
| `-sample_rate`, `-ch_layout` | Raw PCM demuxer options only: a decimal rate from 1 to `INT_MAX`, and a named layout from `channel_layout_map`. |

Refused with `Unsupported ffprobe option '-…'`: `-show_packets`, `-show_frames`, `-count_frames`, `-count_packets`, `-show_entries`, `-read_intervals`, `-show_error`, `-show_data`, `-show_data_hash`, `-data_dump_format`, `-show_programs`, `-show_chapters`, `-show_stream_groups`, `-show_private_data`/`-private`, `-show_log`, the version/pixel-format/section listings, `-unit`, `-prefix`, `-byte_binary_prefix`, `-sexagesimal`, `-pretty`, `-show_optional_fields`, `-analyze_frames`, `-bitexact`, `-find_stream_info`, `-c`/`-codec`, `-o`, `-print_filename`, `-report`, help and informational options, and any option not listed above (Native would try them as AVOptions).

## Writers

`textformat.ts` ports the section stack, `nb_item` bookkeeping, optional fields (the default writer prints `N/A` placeholders, json omits them), `validate_string` in the default replace mode (invalid UTF-8 sequences become U+FFFD exactly as `av_utf8_decode` consumes them), the default writer's `[SECTION]`/`TAG:`/`DISPOSITION:` prefixes and the json writer's escaping, `%*c` indentation and compact mode. Times print with C `%f` semantics: the exact binary value rounded half-to-even (`Number#toFixed` rounds exact ties such as 1/128 the other way).

## Inputs

All text is handled as byte strings (one code unit per byte), so tag keys/values and filenames reach the writer as the C strings Native stores.

- **WAV** (`wav.ts`): `wav_read_header`/`ff_get_wav_header` for RIFF files with PCM (8/16/24/32-bit), IEEE float (32/64-bit), A-law and mu-law, plain or `WAVEFORMATEXTENSIBLE` (channel mask layouts, the mask ignored when its popcount differs, subformat `codec_tag`). `cbSize` extradata, the `nAvgBytesPerSec` override, `fact` handling including the multi-channel correction and truncated data (bitrate-estimated duration), `LIST`/`INFO` tags with `ff_read_riff_info`'s resynchronisation and `ff_riff_info_conv`, footer chunks after `data`, data-before-`fmt`, and the Native invalid-data errors (`invalid start code`, `invalid format`, `too short LIST tag`, `Invalid sample rate`, missing `fmt `/`data`) are reproduced. Detection is `wav_probe` (score 99); a header that `act_probe` would claim is refused.
- **FLAC** (`flac.ts`): `flac_read_header` for files with a `fLaC` marker whose `flac_probe` score is 100: STREAMINFO (duration, time base, extradata), padding/application/seek table/unknown blocks, the STREAMINFO-first and duplicate checks, Vorbis comments with `;` appending, `ff_vorbiscomment_metadata_conv` and the swap-with-last dictionary order, `WAVEFORMATEXTENSIBLE_CHANNEL_MASK` via `strtol(…, 0)` with deletion when valid, `ff_flac_set_channel_layout` defaults, and the decoder's `s16`/`s32` sample format and `bits_per_raw_sample`.
- **Raw PCM** (`raw-pcm.ts`): `pcm_read_header` with the demuxer defaults (44100 Hz mono), `get_bit_rate` and `estimate_timings_from_bit_rate`.
- `estimate_timings` (`timing.ts`) is shared: `update_stream_timings` (including the `filesize*8e6/duration` double bitrate), `fill_all_stream_timings` and the bitrate estimate.
- Errors: missing files, directories, non-directory path components and permission failures print Native's `<name>: <strerror>` line; demuxer failures print `<name>: Invalid data found when processing input`, preceded by the demuxer's own error line where Native logs one (`[wav @ 0x0] …`; Native prints a heap address there). The json writer still prints its `{` … `}` root wrapper, and the exit status is 1, as in Native.

## Refused inputs

- MP4/MOV (`ftyp`/`moov`/`mdat`/… boxes): the stream fields come from H.264/AAC decoder state during `avformat_find_stream_info` (`has_b_frames`, coded size, chroma location, color properties, profile/level, `is_avc`/`nal_length_size` private options) and mov timing rules, which are not ported yet.
- Image pipes (BMP, QOI, PBM family, PNG): `image2pipe` probe scoring and the decoder-derived video fields are not ported; the pinned main reference also has no PNG decoder.
- WAV: RIFX/RF64/BW64, IMA ADPCM and other compressed tags, `wValidBitsPerSample` different from the container size, non-PCM subformat GUIDs, PCM sizes other than 8/16/24/32 (and 32/64 float), inconsistent `block_align`, `pcm_f16le` hack files, zero channels, `bext`, `ID3`, `cue `, `SMV0`, `XMA2`, data chunks of zero/unknown size, truncated `fmt `/`fact`, and PCM whose first 64 KiB contain IEC 61937 sync words (`set_spdif` would turn the stream into AC-3/DTS).
- FLAC: raw frame streams without `fLaC`, a first block other than STREAMINFO when probed (score 50, where other probes could win; compared only with `-f flac`), PICTURE/CUESHEET blocks, `METADATA_BLOCK_PICTURE` and `CHAPTERxxx` comments, ReplayGain comments (stream side data), truncated metadata, STREAMINFO the decoder rejects, and a first frame that does not directly follow the metadata, is not frame/sample 0 or disagrees with STREAMINFO.
- Any other content Native would probe (including bytes Native attributes to obscure formats such as `adp`).

## Known limits

- `pcm_s16le` WAV data that Native's codec probe (`request_probe`) would recognise as a compressed elementary stream (mp3/ac3/aac/...) other than via IEC 61937 bursts is not detected.
- Warnings (Native's `warning` level) are never printed because only error-or-quieter levels are supported.
- No workerd or production Cloudflare evidence; the library path is runtime-neutral and the Node path is compared.

## Evidence

- `tests/differential/ffprobe.test.ts` — 557 command lines compared with the pinned reference `ffprobe` (stdout bytes, exit status, stderr with heap addresses normalised) through the Node filesystem adapter and an in-memory filesystem: every WAV PCM codec at 1/2/6 channels, 42 hand-built WAV edge cases, 6 Native FLAC encodings and 15 rebuilt-metadata FLAC cases, 13 raw PCM demuxers, all five writer variants, stream selection, usage errors and file errors; the Node CLI launcher on its own; and refusal checks.
- `tests/unit/ffprobe.test.ts` — an independent long-division restatement of C `%f`, a naive swap-with-last model of `av_dict_set`, UTF-8 replacement cases, `strtol` base 0, option parsing and refusals, timing estimation, and the library API (refusals, missing files, read budget, cancellation).
