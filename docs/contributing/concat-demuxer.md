# Concat demuxer (`-f concat`)

A port of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavformat/concatdec.c`, with the ffmpeg CLI layer around it, for ffconcat scripts whose files are PCM WAV files with one shared stream layout. `ffmpeg -f concat [-safe 0] -i list.txt -c copy out.wav` and decoding through the demuxer (`-c:a pcm_*`, or the muxer's default PCM codec) write WAV, W64, AIFF (mono/stereo), AU, raw PCM, framecrc/framemd5/framehash and the md5/hash/streamhash/crc/null outputs, byte-identical to the pinned darwin-arm64 reference. Capability: `demuxer.concat` (`partial`). The `concat:` protocol is a separate capability and is not implemented.

Provenance: `packages/containers/NOTICE-CONCAT` and `packages/avformat/NOTICE-CONCAT`.

## Code

| File | Role |
|---|---|
| `packages/containers/src/concat/script.ts` | `parseConcatScript`: the line reader, `get_keyword`, `av_get_token`, the directive table, `safe_filename`, `add_file`'s URL resolution (`url_find_protocol`, `ff_make_absolute_url2`), `av_dict_set`/`av_dict_parse_string`, `av_packet_pack_dictionary`, and the duration pass of `concat_read_header`. Native failures throw `ConcatScriptError` (status and log lines); unported directives throw `ConcatScriptRefusal`. |
| `packages/avformat/src/concat-demuxer.ts` | The route: demuxer options, inner file opening and validation, `planConcatTimeline` (open_file/concat_read_packet), the CLI's `ts_offset` and `mux_fixup_ts`, and the copy/decode packet streams into the registry muxers. |

The route is dispatched from `createMediaBackend` before every other route when an input declares `-f concat`.

## Script

- **Lines.** `ff_read_line_to_bprint_overwrite`: a line ends at CR, LF, CRLF or NUL; bytes are handled as bytes (paths and log lines are decoded as UTF-8 only at the VFS and diagnostic boundary).
- **Keywords.** `get_keyword` splits on space, tab, CR and LF; an empty line or a keyword starting with `#` is skipped. Unknown keywords fail with `Line N: unknown keyword 'x'`.
- **Directives.** `ffconcat version 1.0` (anything else: `Line N: invalid version`), `file` (an `av_get_token` string: backslash escapes, single quotes, trailing unprotected whitespace trimmed; empty: `Line N: string required`), `duration`/`inpoint`/`outpoint` (`av_parse_time` durations; `Line N: invalid duration 'x'` with EINVAL or ERANGE), `file_packet_meta key value`, `file_packet_metadata key=value` (with its deprecation warning; the empty pair separator makes the first value take the rest of the string), `stream`, `exact_stream_id` (strtol base 0, truncated to int), `stream_meta`, and `chapter id start end` (an end before the start logs `Chapter end time E before start S` and, through concatdec.c's positive `ENOMEM`, ends parsing successfully). `Line N: X without file` / `without stream` / `not allowed if safe` are checked before the arguments.
- **End checks.** No `file` line: AVERROR_INVALIDDATA without a message; the last file's inpoint after its outpoint: the same; files with a known duration (user, or outpoint − inpoint) up to the first unknown one give `avf->duration`, and a sum beyond INT64_MAX (computed as concatdec.c does, in unsigned arithmetic — so a negative first duration fails) is AVERROR_INVALIDDATA.
- **Safe mode.** `-safe 1` (the default) refuses names with characters outside `[A-Za-z0-9_-.]`, a component starting with `.` or an absolute path: `Unsafe file name 'x'`, "Operation not permitted", status 255.
- **URLs.** A name with a protocol prefix `avio_find_protocol_name` knows stays verbatim; anything else is resolved against the script's URL (`ff_make_absolute_url2` without DOS paths: the script's directory plus the name, no `..` simplification — the VFS then resolves `.`/`..` lexically, refusing paths above the root). Protocols of the reference build other than `file`, `crypto` and `data` fail with `Protocol 'x' not on whitelist 'file,crypto,data'!`; the write-only ones (`icecast`, `md5`, `prompeg`, `tee`) with `Impossible to open the 'x' protocol for reading` (EIO); unknown schemes with "Protocol not found" (status 8). `file:` URLs need an absolute path; `crypto:`, `data:`, the `option`, `stream_codec` and `stream_extradata` directives and names containing a backslash are refused.

## Options

`-safe`, `-auto_convert`, `-segment_time_metadata` (AV_OPT_TYPE_BOOL: `set_string_bool`, `Unable to parse "x" option value "v" as boolean` and `Error setting option x to value v.`, EINVAL) and `-recursion_depth` (plain integers; out of range: `Value -1.000000 for parameter 'recursion_depth' out of range [0 - 2.14748e+09]`, ERANGE; 0: `Too deep recursion`). They apply after the script is opened, in `format_opts` dictionary order. `auto_convert` only affects H.264 inner streams, which are not ported. Other input options (`-ss`, `-t`, ...) are refused.

## Timeline

For each file, `open_file` sets `start_time` (0 for the first file, else the previous start plus the previous `get_best_effort_duration`: the user duration, else outpoint − file_inpoint, else the inner `avf->duration` — the sample count rounded to microseconds by `update_stream_timings` — minus the inpoint, saturating), `file_inpoint` (the inpoint or the WAV start time 0) and, with `-segment_time_metadata 1`, appends `lavf.concatdec.start_time` and `lavf.concatdec.duration` to the file's metadata (`av_dict_set` order). An inpoint seeks like `avformat_seek_file(..., INT64_MIN, ts, ts, 0)`: `av_seek_frame` with AVSEEK_FLAG_BACKWARD rescales to the sample (nearest), and `ff_pcm_read_seek` rounds the byte position down to a block. Packets are the WAV demuxer's `ff_pcm_default_packet_size` spans from the seek point; the first packet whose dts reaches the outpoint ends the file. Every packet gets `av_rescale_q(start_time − file_inpoint, AV_TIME_BASE_Q, 1/rate)` added to pts and dts and, when the file has metadata, one `Strings Metadata` side data entry (`av_packet_pack_dictionary`).

The CLI then subtracts `ts_offset` (the first packet's pts, as `ic->start_time`, rescaled through microseconds), copies (`of_streamcopy`'s `av_rescale_delta` is the identity at equal time bases) or decodes and re-encodes each packet as one frame (`audio_ts_process` is the identity as well), and `mux_fixup_ts` repairs a DTS below the previous one (AVFMT_TS_NONSTRICT formats keep a repeated DTS, aiff/au add one; the warning `Non-monotonic DTS; previous: P, current: C; changing to M. ...` when the step exceeds 2). framecrc/framemd5/framehash print those timestamps; the other muxers ignore them.

## Failures and the order of checks

1. CLI, option and output checks (no I/O).
2. The script opens (a missing script is the VFS's "Input not found").
3. Demuxer option values, then the script parse: the log lines are diagnostics, the final message is `Error opening input: <strerror>` with Native's status (183 invalid data, 234 EINVAL, 222 ERANGE, 255 EPERM, 254 ENOENT, 251 EIO, 8 protocol not found).
4. The first file: `Impossible to open 'url'` with its status. Later files are opened too, so that unported ones are refused before any output; when a later file cannot be opened, the output still gets every packet before it and the command ends with `Impossible to open 'url'` and `Error during demuxing: <strerror>`, status 0, as Native does.
5. A declared stream that matches no inner stream (`exact_stream_id` other than 0): `Output file does not contain any stream` (234).

## Refused before any output

Inner files that are not PCM WAV (MP3, FLAC, MP4/MOV, MPEG-TS, Matroska, Ogg, FLV, ADPCM WAV, ...), nested concat scripts, files whose codec, rate, channel count, mask or block size differs from the first file's, inpoints at or past a file's end (Native's result depends on the AVIOContext buffer and `seek_frame_generic`), an inpoint on a WAV whose byte-rate field is not rate × block size, a file that fails to open before the first packet (Native fails inside `avformat_find_stream_info`), WAV/W64 fact-chunk codecs (`pcm_f32le`, `pcm_f64le`, G.711) over a timeline with gaps or overlaps, AIFF with more than two channels (the AIFF muxer here writes CHAN bitmaps where aiffenc.c writes layout tags, also on the plain PCM path), float-to-integer decoding without `-cpuflags 0`, filters, resampling, channel conversion, other encoders and outputs, several declared streams, time selection and timestamp jumps beyond the CLI's 30-hour `dts_error_threshold`.

## Tests

- `tests/unit/concat-demuxer.test.ts`: `av_get_token`, `safe_filename`, strtol and the line reader against naive restatements on random inputs, `av_dict_set` order and packing, URL resolution against a naive directory join, every directive and failure status, `planConcatTimeline` against a naive packet-by-packet `concat_read_packet` simulation (3000 random scripts), and the route's refusals, option errors and late open failures on an in-memory file system.
- `tests/differential/concat-demuxer.test.ts` runs the pinned reference at test time: 423 byte-identical commands — 12 codec/rate/layout shapes copied and decoded into every output family; fixed and 40 random inpoint/outpoint/duration scripts (gaps, overlaps, negative values, the NONSTRICT repair and its warnings); packet metadata, segment metadata, streams, chapters, quoting, CRLF/NUL lines, subdirectories, `-safe 0` absolute and `file:` paths; Native failures (parse errors, unsafe names, 14 protocols, option values, missing files) with the same messages and statuses; late open failures; refusals; the Node CLI launcher; the timed backend refusal.
