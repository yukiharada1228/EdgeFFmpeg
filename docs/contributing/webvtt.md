# WebVTT subtitles (`.vtt`)

WebVTT extends the [text subtitle path](subtitles.md) with ports of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) webvtt demuxer and muxer (`libavformat/webvttdec.c`, `webvttenc.c`) and the webvtt decoder and encoder (`libavcodec/webvttdec.c`, `webvttenc.c`). Examples: `ffmpeg -i in.vtt out.vtt`, `-i in.vtt -c copy out.vtt`, `-i in.vtt out.srt`, `-i in.srt out.vtt`, `-i in.vtt out.ass`, `-i in.ass out.vtt`, `-ss 2 -i in.vtt -c copy out.vtt`, `-i in.vtt -map 0 -c copy -f framemd5 out.md5`, `ffprobe -show_packets in.vtt`. Outputs are byte-identical to the pinned reference on the scoped subset.

Provenance is in `packages/containers/NOTICE-WEBVTT`, `packages/avcodec/NOTICE-WEBVTT` and `packages/avformat/NOTICE-WEBVTT`.

| File | Contents |
|---|---|
| `packages/containers/src/subtitles/demux.ts` | `webvtt_probe`, `ff_subtitles_read_chunk` over the raw bytes, `read_ts` and `webvtt_read_header` (`openWebvtt`), on the subtitle queue shared with srt/ass. |
| `packages/containers/src/subtitles/mux.ts` | `webvtt_write_time` and the webvtt muxer (`WebvttMuxer`). |
| `packages/avcodec/src/subtitles/webvtt.ts` | `webvtt_event_to_ass` with the inline-timestamp karaoke segmentation, the webvtt decoder and the webvtt encoder over `ass_split`. |
| `packages/avformat/src/subtitle-output.ts` | The CLI route (shared with srt/ass): `.vtt`/`-f webvtt` inputs and outputs, the decoder's packet time base, the WebVTT side data in framecrc/framemd5. |
| `packages/avformat/src/ffprobe/subtitles.ts` | ffprobe stream/format fields and packets (with `WebVTT ID`/`WebVTT Settings` side data) for WebVTT inputs. |

## Routes

An input is WebVTT when declared with `-f webvtt`, or when it carries the `webvtt_probe` signature (`WEBVTT` after an optional UTF-8 BOM, followed by the end, a line break, a tab or a space) and its name or the output's names a text subtitle file (`.vtt`/`.webvtt` inputs, `.vtt` outputs). Native also attributes a `.vtt` file *without* the signature to the webvtt demuxer by extension (score 1) when no other demuxer claims it; that fallback is not reproduced and such inputs are refused unless declared. A `.vtt` file that probes as SRT (an event number, then an SRT-like timing line) goes to the srt demuxer, as in Native.

| Output | Codecs | Notes |
|---|---|---|
| `.vtt`, `-f webvtt` | webvtt (default), copy of webvtt | Other codecs fail like Native in `avformat_write_header` (`webvtt muxer supports only codec webvtt for type subtitle`, exit 234). |
| `.srt`, `.ass`/`.ssa` | as in [subtitles.md](subtitles.md) | Copying webvtt fails like Native (`Unsupported subtitles codec: webvtt`, `ass muxer supports only codec ass ...`). |
| `-f framecrc`, `-f framemd5` | copy, webvtt, subrip/srt, text, ass/ssa | Stream copy lists the `WebVTT ID` and `WebVTT Settings` side data (`S=n`). |

Stream selection, `-c`/`-map` spellings, `-sn`, `-ss`/`-t`/`-to`/`-itsoffset`, `-bitexact` and `-sub_charenc` behave as described in [subtitles.md](subtitles.md). The webvtt muxer's time base is 1/1000 and, like srt, it does not set `AVFMT_TS_NEGATIVE`, so `avoid_negative_ts` shifts the first dts to zero.

## Demuxer

- The file is read in chunks (`ff_subtitles_read_text_chunk` on the raw `AVIOContext`): leading line breaks are skipped, a chunk ends at a blank line (the second counted line break: a line feed, or a CR after a CR, so two lone CRs count once), a NUL byte or the end of the file, and trailing line breaks are dropped. The BOM is not skipped by the reader; the header check matches `\xEF\xBB\xBFWEBVTT`.
- Chunks starting with `WEBVTT`, `STYLE`, `REGION` or `NOTE` (prefix matches, anywhere in the file) are skipped, as upstream does; region definitions and cue styles are therefore dropped, like Native.
- A first line without `-->` is the cue identifier (`AV_PKT_DATA_WEBVTT_IDENTIFIER`). The start time is `%u:%u:%u.%u` or `%u:%u.%u` (fractions are plain integers: `.5` is 5 ms; `%u` accepts signs and wraps into `int`), the end time follows the first `-->` after a run of spaces/tabs, and the rest of the timing line after the end token and its blanks is the settings side data (`AV_PKT_DATA_WEBVTT_SETTINGS`). The remaining lines are the payload (possibly empty).
- The first chunk whose timing does not parse **ends reading**: later cues are never read (Native does the same).
- Packets: pts and duration (`end - start`, 64-bit) in milliseconds, `pos` the file position after the cue's chunk. The queue sorts by (pts, pos), repairs negative durations from the next cue and drops consecutive duplicates (payload, pts and duration; side data is not compared). Input `-ss` uses the queue seek.
- The demuxer's `kind` option (stream disposition) is refused.

## Codecs

- **webvtt decoder:** `<i>`, `<b>`, `<u>` and their closers become `{\i1}`/`{\i0}` etc. (a prefix match on the tag body, so `<b.loud>` and `<in>` count), every other tag is dropped, an unterminated `<` ends the text, `{` becomes `\{{}` and `\` becomes `\` + U+2060, `&gt; &lt; &lrm; &rlm; &amp; &nbsp;` are decoded (`&nbsp;` to `\h`), a line feed followed by more text is `\N` (a final one stays a byte), CR is dropped. Inline cue timestamps (`<hh:mm:ss.mmm>`, `<mm:ss.mmm>`) strictly inside the cue and increasing split it into `{\kfN}` karaoke segments, in centiseconds rounded against the cue start. The cue span is the packet pts/duration through the decoder's packet time base, i.e. *after* `-itsoffset`/input `-ss` shifts. The ASS header is the default one (`-bitexact` drops the Lavc version).
- **webvtt encoder:** over `ass_split` of the decoder's header: the dialogue style adds `<b>`, `<i>`, `<u>` when it differs from the defaults, `\b`/`\i`/`\u` overrides open and close tags through a 64-entry stack, `\s` is ignored, `\r` closes everything and applies the named style, line breaks become line feeds; colours, fonts, alignment and positioning are dropped. ASS escapes such as `\{{}` or `\h` are not undone (the text passes through as written, as in Native). An empty result is an empty packet.
- **webvtt muxer:** `WEBVTT\n`, then per packet `\n`, the identifier line, `[HH:]MM:SS.mmm --> [HH:]MM:SS.mmm` (hours only when positive; C integer division, so negative times print with signs), ` settings`, `\n`, the payload and `\n`. Side data only exists on stream copy, so re-encoded cues lose identifiers and settings, as in Native.

## ffprobe

`-show_streams`, `-show_format` and `-show_packets` (default and json writers, `-select_streams`) for WebVTT inputs (probed or `-f webvtt`): `codec_name=webvtt`, `time_base=1/1000`, `format_name=webvtt`, packets with the `WebVTT ID`/`WebVTT Settings` side data types.

## Refused

WebVTT in Matroska (`S_TEXT/WEBVTT`: the Matroska muxer and demuxer ports have no subtitle tracks; WebM output as `D_WEBVTT/SUBTITLES` is implemented, see [WebM muxer](webm-mux.md)) and MP4 (WebVTT into mp4/mov/ipod fails like Native: no codec tag; `-c:s mov_text` converts, see [mov_text subtitles](mov-text.md)); `.webvtt` outputs (no muxer claims that extension; Native fails to choose a format); undeclared `.vtt` inputs without the signature; `-kind`; everything [subtitles.md](subtitles.md) refuses.

## Tests

- `tests/unit/subtitles-webvtt.test.ts`: the demuxer, muxer, decoder and encoder against naive restatements (300 well-formed files through demux and byte-exact copy, 300 through decode to ASS and re-encode to WebVTT tags, 3000 muxer timestamps against C division and printf, 2000 random karaoke cues against a naive centisecond computation), chunking, timing, queue and conversion edge cases checked against Native, route refusals and conversions through the backend, and ffprobe fields.
- `tests/differential/subtitles-webvtt.test.ts`: 8 fixtures (`tests/fixtures/subtitles/*.vtt`, written by `generate.py`) in 20 shapes, the SRT/ASS fixtures converted to WebVTT in 5 shapes, 44 option spellings, 160 generated hostile files (`randomVtt` in `tests/helpers/subtitle-fuzz.ts`) in 11 shapes, declared and probed, Native's failures with the same message and status, refusals, the Node CLI launcher, and ffprobe on the fixtures and 60 generated files in 8 option sets (plus the ffprobe launcher). About 1260 ffmpeg and 920 ffprobe commands are byte-identical to the pinned reference.
