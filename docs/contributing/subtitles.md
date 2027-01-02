# Text subtitles: SRT and ASS (`.srt`, `.ass`/`.ssa`)

The first subtitle path in EdgeFFmpeg: ports of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) srt and ass demuxers and muxers, the subrip (`srt`) and ass (`ssa`) decoders, the subrip (`srt`), text and ass (`ssa`) encoders, the ffmpeg CLI's subtitle decode/encode/copy path and ffprobe's stream, format and packet listings for these inputs. Examples: `ffmpeg -i in.srt out.ass`, `-i in.ass out.srt`, `-i in.srt -c copy out.srt`, `-ss 2 -i in.srt -c copy out.srt`, `-itsoffset -1.5 -i in.ass out.ass`, `-i in.srt -map 0 -c copy -f framemd5 out.md5`, `ffprobe -show_packets -show_streams in.srt`. Outputs are byte-identical to the pinned reference on the scoped subset.

WebVTT (`.vtt`) inputs and outputs use the same route; see [WebVTT subtitles](webvtt.md). So do MicroDVD (`.sub`),
MPL2 (`.txt`/`.mpl2`) and LRC (`.lrc`) inputs and the microdvd and lrc outputs; see
[MicroDVD, MPL2 and LRC](microdvd-mpl2-lrc.md), and SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS,
MPSub and AQTitle inputs and the jacosub output; see [legacy text subtitles](legacy-text-subtitles.md). mov_text (encoding into
mp4/mov/ipod, decoding MP4/MOV tx3g/text tracks, stream copy) extends it; see [mov_text subtitles](mov-text.md).

Provenance is in `packages/containers/NOTICE-SUBTITLES`, `packages/avcodec/NOTICE-SUBTITLES` and `packages/avformat/NOTICE-SUBTITLES`; the libc conversions are described in `packages/avutil/NOTICE`.

| File | Contents |
|---|---|
| `packages/avutil/src/c-scan.ts` | `sscanf` (integer, `%c`, scanset and `%n` conversions), `strtol`/`strtoul` and `atoi` on byte strings, as the darwin-arm64 libc performs them (LP64 saturation, 32-bit narrowing, the `0x` push-back). |
| `packages/containers/src/subtitles/demux.ts` | `FFTextReader`, `ff_subtitles_read_line`, the subtitle queue (sort, duration repair, duplicate drop, seek) and the srt/ass probes and demuxers. |
| `packages/containers/src/subtitles/mux.ts` | The srt and ass muxers and `ffio_write_lines`. |
| `packages/avcodec/src/subtitles/ass.ts` | The default ASS script header and `ff_ass_get_dialog`. |
| `packages/avcodec/src/subtitles/ass-split.ts` | `ass_split.c`: header parsing (styles, Format orders), dialogue splitting and override-code callbacks. |
| `packages/avcodec/src/subtitles/html.ts` | `ff_htmlmarkup_to_ass` and `av_parse_color` (name table shared from avutil). |
| `packages/avcodec/src/subtitles/codecs.ts` | The decoders and encoders, and `utf8_check`. |
| `packages/avformat/src/subtitle-output.ts` | The CLI route: options, probing, stream and codec selection, demux timestamps, decode, encode, mux timestamps, the srt/ass muxers and the framecrc/framemd5 listings. |
| `packages/avformat/src/ffprobe/subtitles.ts` | ffprobe stream/format fields and packets for SRT/ASS inputs (`show.ts` prints subtitle streams and packets). |

All text is handled as byte strings (one UTF-16 code unit per byte), so C string semantics (NUL terminators, `strcspn`, byte lengths) carry over unchanged.

## Routes

The route takes a request when an input or output names `srt`/`ass` with `-f`, or an input or output path ends in `.srt`, `.ass` or `.ssa` (case-insensitive). An undeclared input must then probe as SRT or ASS (`srt_probe`/`ass_probe` return `AVPROBE_SCORE_MAX` on the first 2048-byte window, doubled while nothing matches); otherwise, without a subtitle output, the request falls through to the other routes, and with one it is refused (`Cannot attribute ... to the srt or ass demuxer`). Native may still attribute such a file to another demuxer, or fail with `Invalid data found when processing input` (183); neither is guessed.

| Output | Codecs | Notes |
|---|---|---|
| `.srt`, `-f srt` | subrip/srt (default), text, copy of subrip | Other codecs fail in `srt_write_header` like Native (`Unsupported subtitles codec: ass`, exit 234). |
| `.ass`, `.ssa`, `-f ass` | ass/ssa (default), copy of ass | Other codecs fail like Native (`ass muxer supports only codec ass for type subtitle`, exit 234). |
| `-f framecrc`, `-f framemd5` | copy, subrip/srt, text, ass/ssa | No default subtitle encoder: `-map 0` without `-c` fails like Native (`Encoder not found`, exit 8); without `-map` only `-c:s`/`-scodec` selects the stream. |

### Stream selection and codecs

- One input and one output. The single subtitle stream is selected automatically for srt/ass outputs (`map_auto_subtitle`), or by a `-c:s`/`-scodec` name, or by `-map 0`, `0:s`, `0:0`, `0:s:0`. `-sn` disables it (also with `-map`), giving `Output file does not contain any stream` (234).
- Maps that match nothing (`0:a`, `0:s:1`, negative maps) fail with `Stream map '' matches no streams.` (234); `-map 1` fails with `Invalid input file index` (234). Optional `?` maps and several maps are refused.
- `-c`/`-codec` with no specifier, `s`, `s:0` or `0` apply; `-vcodec`/`-acodec` and other specifiers are ignored like Native. Encoders: `subrip`/`srt`, `text`, `ass`/`ssa`, `copy`; others are refused.

### Timestamps

- **Demux (`ifile_open`, `ts_fixup`):** `ic->start_time` is unset for these demuxers after `avformat_find_stream_info`, so `ts_offset` is `-itsoffset - -ss` only. Input `-ss` seeks with `avformat_seek_file(INT64_MIN, ts, ts)`: the time is rescaled to the stream time base (nearest for `ts`, down for `max_ts`), the queue picks the nearest lower event and then earlier events still on screen; when the selected event lies after `max_ts` the seek fails silently and reading starts at the beginning. The demuxer dts estimate is the packet dts in microseconds.
- **Stream copy (`of_streamcopy`):** input `-t`/`-to` ends the copy when the dts estimate reaches the recording time; output `-t` ends it at `recording_time + start`; output `-ss` drops packets before it until the first copied one, then shifts every packet by it. `copy_prior_start` is -1, so nothing before the input seek point is dropped.
- **Transcode (`transcode_subtitles`, `do_subtitle_out`):** the decoder sees every packet (input `-t` does not apply). `sub->pts` is the packet pts in microseconds and `end_display_time` the duration in milliseconds as a 32-bit unsigned value (negative durations wrap). Events before output `-ss` are dropped, the output `-t` check runs on `pts - ss`, and the encoded packet keeps the *unshifted* pts (so output `-ss` does not move transcoded events, as in Native).
- **Mux (`mux_fixup_ts`, `mux.c`):** packets are rescaled to the muxer time base (srt 1/1000, ass 1/100; framecrc/framemd5 keep the input time base for copy and 1/1000000 for encoded packets), with durations rescaled only when positive. srt (no `AVFMT_TS_NEGATIVE`) shifts everything so that the first dts is not negative (`avoid_negative_ts` auto); ass (`AVFMT_NOTIMESTAMPS`) and the checksum muxers (`AVFMT_TS_NEGATIVE`) print negative times as they are, e.g. `0:00:-2.00`, and the ass muxer clamps hours above 9 to `9:59:59.99`.

### Demuxers

- **srt:** lines are read into a 4096-byte buffer (longer lines split), a timing line is `%d:%d:%d%*1[,.]%d --> %d:%d:%d%*1[,.]%d` with optional `X1:.. X2:.. Y1:.. Y2:..` coordinates (Subtitle Position side data), a numeric line before a timing line is cached as the event number and kept as text otherwise (a trailing number at EOF is text), empty payloads are dropped, durations are `int` differences, the queue is sorted by (pts, position), negative durations become the gap to the next event, and consecutive duplicates are dropped.
- **ass:** `Dialogue:` lines with a positive duration become packets `ReadOrder,Layer,rest`; everything else (including zero or negative durations, comments and the script header) is the extradata header. A NUL byte ends reading.
- A UTF-8 BOM is skipped; UTF-16 BOMs are refused (FFmpeg converts UTF-16 to UTF-8, which is not ported).

### Codecs

- **subrip decoder:** coordinates become `{\an5}{\pos(x,y)}` (or `{\an1}`) in 384x288 from an assumed 720x480; `ff_htmlmarkup_to_ass` converts `<b>/<i>/<u>/<s>`, `<font size/color/face>` with its 16-level stack, `<br>`, keeps the first `{\anN}` and drops other `{\...}` and `{X:...}` blocks, drops unknown tag-like markup, keeps `<<`, strips spaces at line ends and stops at a blank line; `av_parse_color` accepts `#RRGGBB[AA]`, `0x...`, the 140 names and `@alpha`. A `random`/`bikeshed` colour is refused (Native draws a random colour).
- **ass decoder:** the extradata is the subtitle header; packets are copied.
- **UTF-8 check:** events that are not valid UTF-8 (`utf8_check`) are dropped with `Invalid UTF-8 in decoded subtitles text` (exit status stays 0, as in Native); stream copy keeps the bytes. `-sub_charenc` fails like Native without iconv (`Function not implemented`, exit 178) when a decoder is opened and is ignored for stream copy.
- **subrip encoder:** `ass_split` parses the decoder's header (V4+ and V4 styles, Format orders, short Style lines reading on into the next line), the dialogue's style adds `<font face size color>`, `<b>`, `<i>`, `<u>` and `{\anN}` when it differs from Arial/16/white/2, and the override callbacks produce `<b>`/`<i>`/`<u>`/`<s>`, `<font color/face/size>` (closing through the tag stack), `{\anN}` once, `\N`/`\n` line breaks, `\r` resets. An unterminated override block stops the event without closing its tags, which stay open into the next event, as in Native. The text encoder keeps only text and line breaks.
- **ass encoder:** the header is the decoder's subtitle header; one rect per packet is copied. The muxer writes the header up to the `[Events]` Format line (line endings normalised), dialogues in ReadOrder (`ReadOrder gap` flushes at the end), then the rest of the header.
- `-bitexact` or `-flags +bitexact` *before* `-i` drops the `Lavc63.1.102` version from the subrip decoder's header; output `-bitexact`/`-fflags +bitexact` drops `#software` from framecrc/framemd5.

## ffprobe

`-show_streams`, `-show_format` and `-show_packets` with the default and json writers, `-select_streams s`, and `-f srt`/`-f ass`. Subtitle streams print `width`/`height` as optional `N/A`, no start time or duration unless packets were read (`update_initial_timestamps` sets the start time from the first packet), `nb_read_packets` when packets were read, and ASS `extradata_size`. Packets print pts/dts/duration (a zero duration is the optional `N/A`), size, position, `K__` and the Subtitle Position side data. `-show_packets` is refused for every other input.

## Refused

Subtitles muxed into Matroska, MPEG-TS or AVI (mov_text into mp4/mov/ipod is implemented, see [mov_text subtitles](mov-text.md)); subtitle burn-in (the `subtitles`/`ass` filters need libass, which the reference build lacks) and filter graphs; `-copyts`; `-fix_sub_duration` and other subtitle options the parser does not know; several inputs or outputs (mixing subtitle streams with audio/video is not scheduled); several or optional maps; encoders other than subrip/srt/text/ass/ssa/webvtt/mov_text; framehash; pipes; UTF-16 input; bitmap subtitles and other subtitle formats.

## Tests

- `tests/unit/subtitles-srt-ass.test.ts`: the ports against naive restatements (a well-formed SRT grammar through demux, decode, ASS mux and back to SRT on 300 generated files; muxer timestamp formatting; `ffio_write_lines`; `utf8_check` against a fatal `TextDecoder`), 2500 recorded darwin-arm64 `sscanf` calls and 1500 `strtol`/`atoi`/`strtoul` calls (`tests/fixtures/subtitles/libc-vectors.json`, recorded by the C harnesses in `tests/fixtures/subtitles/libc/`), demuxer, codec and route edge cases, Native error statuses and refusals.
- `tests/differential/subtitles-srt-ass.test.ts`: every fixture in 18 shapes (transcode, copy, framecrc/framemd5, input and output `-ss`/`-t`/`-to`, `-itsoffset`), 48 option spellings, 320 generated hostile SRT/ASS files (`tests/helpers/subtitle-fuzz.ts`) in 11 shapes, declared and probed, Native's failures with the same message and status, refusals, the Node CLI launcher, and ffprobe on the fixtures and 60 generated files in 8 option sets (plus the ffprobe launcher). About 2300 ffmpeg and 1070 ffprobe commands are byte-identical to the pinned reference.
