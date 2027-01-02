# Legacy text subtitles (SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub, AQTitle)

These formats extend the [text subtitle path](subtitles.md) (see also [MicroDVD, MPL2 and LRC](microdvd-mpl2-lrc.md)) with ports of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) demuxers `libavformat/samidec.c`, `subviewerdec.c`, `subviewer1dec.c`, `vplayerdec.c`, `realtextdec.c`, `jacosubdec.c`, `stldec.c`, `pjsdec.c`, `mpsubdec.c` and `aqtitledec.c`, the jacosub muxer (`jacosubenc.c`), and the decoders `libavcodec/samidec.c` (through the `htmlsubtitles.c` port), `subviewerdec.c`, `realtextdec.c`, `jacosubdec.c` and `textdec.c`'s vplayer/stl/pjs/subviewer1 decoders (the text decoder reads MPSub and AQTitle streams). Examples: `ffmpeg -i in.smi out.srt`, `-i in.sub out.ass` (SubViewer), `-i in.rt out.vtt`, `-i in.jss -c:s copy out.jss`, `-subfps 30000/1001 -i in.aqt out.srt`, `-keep_ass_markup 1 -i in.txt out.ass` (VPlayer), `-i in.sub -c copy out.lrc` (MPSub), `ffprobe -show_packets -show_format in.sub`. Outputs are byte-identical to the pinned reference on the scoped subset.

Provenance is in `packages/containers/NOTICE-LEGACY-TEXT-SUBTITLES`, `packages/avcodec/NOTICE-LEGACY-TEXT-SUBTITLES`, `packages/avformat/NOTICE-LEGACY-TEXT-SUBTITLES` and `packages/avutil/NOTICE` (the sscanf port).

| File | Contents |
|---|---|
| `packages/containers/src/subtitles/legacy-text-formats.ts` | The ten probes, `probeTextSubtitleWindow` (av_probe_input_format3 over every text subtitle probe: the unique best score, a tie leaves none), the read_header ports (`openSami`, `openSubviewer`, `openSubviewer1`, `openVplayer`, `openRealtext`, `openJacosub`, `openStl`, `openPjs`, `openMpsub`, `openAqtitle`) with `ff_smil_extract_next_text_chunk`/`ff_smil_get_attr_ptr`, `av_sscanf`'s `%lld` (musl intscan) for MPSub and `av_gcd`, and `SubtitleReadHeaderError` for read_header failures. |
| `packages/containers/src/subtitles/demux.ts` | The queue's merged insertion and `libcQsort`: the darwin-arm64 libc qsort (Apple's Bentley-McIlroy variant with its depth limit and heapsort fallback) used by `ff_subtitles_queue_finalize`, so events with equal (pts, pos) keep Native's order. |
| `packages/containers/src/subtitles/mux.ts` | The jacosub muxer (`JacosubMuxer`). |
| `packages/avcodec/src/subtitles/legacy-text.ts` | The sami, subviewer, realtext and jacosub decoders and the `'|'` line break decoders (`LinebreakTextDecoder`). |
| `packages/avcodec/src/subtitles/microdvd-mpl2-text.ts` | `ff_ass_bprint_text_event`'s custom line breaks. |
| `packages/avformat/src/subtitle-output.ts` | The CLI route: the new inputs and names, the jacosub output, the Matroska header failure, the decode error rate exit, packets without timestamps. |
| `packages/avformat/src/ffprobe/subtitles.ts` | ffprobe stream/format fields, SubViewer format tags, packets and read_header failures for these inputs. |

## Routes

An input is one of these formats when declared with `-f sami|subviewer|subviewer1|vplayer|realtext|jacosub|stl|pjs|mpsub|aqtitle`, or when the probes attribute it and its name or the output's names a text subtitle file (`.smi`, `.sami`, `.sub`, `.txt`, `.rt`, `.jss`, `.js`, `.stl`, `.pjs`, `.aqt` inputs; `.jss`/`.js` outputs). Probing follows `av_probe_input_buffer2`: the 2048-byte window doubles up to 1 MiB, and in each window every text subtitle probe (these ten, srt, ass, webvtt, microdvd, mpl2, lrc) is scored; a unique best score above `AVPROBE_SCORE_RETRY` (25) wins, a tie leaves the window undecided. libavformat/tty.c's probe (the ANSI art demuxer) is scored too, as it claims plain text by name: for a `.txt` (or `.ans`, `.art`, `.asc`, `.diz`, `.ice`, `.nfo`, `.vt`) window whose first 8 and more than 400 bytes are printable ASCII, ESC, LF or CR it scores `cnt * 99 / size` (99 for plain ASCII), beating jacosub (51), subviewer1, realtext, mpsub, aqtitle and subviewer (50 or less), though not vplayer's 100. Native then opens a tty video stream (a subtitle output fails with `Output file does not contain any stream`); the tty demuxer is not ported, so such inputs are refused (declare the subtitle format with `-f` to read them as subtitles), in ffprobe too.

| Probe | Score | Condition |
|---|---|---|
| sami | 100 | `<SAMI>` at the start of the text (after a UTF-8 BOM) |
| subviewer | 50 / 33 | a `h:m:s.f,h:m:s.f` line followed by a character / `[INFORMATION]` (after a BOM) |
| subviewer1 | 50 | `******** START SCRIPT ********` anywhere before the first NUL |
| vplayer | 100 | `h:mm:ss.cc` or `h:mm:ss` (width-limited) followed by `:`, space or `=` |
| realtext | 50 | `<window` in any case at the start of the text |
| jacosub | 51 | the first line that is not blank or a `#` directive is a timed line (`h:m:s.f h:m:s.f c` or `@start @end c` with start < end) |
| stl | 100 | after blank, `$` and `//` lines, `hh:mm:ss:ff , hh:mm:ss:ff , c` |
| pjs | 100 | `start,end,c` with the second quote before the first line break |
| mpsub | 50 / 16 | a line starting with `FORMAT=TIME` / another `FORMAT=` |
| aqtitle | 50 | `-->> <frame>` at the start |

So a JACOsub file whose first line is `0:00:01.00 0:00:02.00 text` is VPlayer (100 beats 51), as in Native. Native also accepts a best score at or below the retry score once the whole file has been probed (mpsub's `FORMAT=<fps>` 16, or the extension-only score 1 of `.smi`, `.rt`, `.stl`, `.pjs`, `.aqt` names when nothing else matches); these are not attributed here, since demuxers that are not ported may claim such files (declare the format with `-f`).

| Output | Codecs | Notes |
|---|---|---|
| `.jss`, `.js`, `-f jacosub` | copy of jacosub | The extradata (the `#S`/`#T` directives) then every packet's bytes. No jacosub encoder exists: without `-c:s`, Native creates no stream (`Output file does not contain any stream`, exit 234); `-map 0` fails choosing the default encoder and `-c:s jacosub` (like `sami`, `subviewer`, `subviewer1`, `vplayer`, `realtext`, `stl`, `pjs`) is an unknown encoder (exit 8); other codecs fail in `avformat_write_header` (`jacosub muxer supports only codec jacosub for type subtitle`, exit 234). |
| `.mkv`, `-f matroska` with `-c:s copy` | — | Every codec here except text has no Matroska codec ID: `Subtitle codec sami (94220) is not supported.` and `Could not write header (incorrect codec parameters ?): Function not implemented` (exit 178), as in Native. Text (MPSub, AQTitle) is a valid `S_TEXT/UTF8` track whose muxing, like any text subtitle into Matroska, is not implemented (refused). |
| `.srt`, `.ass`/`.ssa`, `.vtt`, `.lrc`, `-f framecrc`, `-f framemd5` | as in [subtitles.md](subtitles.md) | Copying these codecs into srt/ass/webvtt/lrc fails like Native (`Unsupported subtitles codec: sami`, ...); MPSub and AQTitle carry the text codec, which srt and lrc copy, as in Native. |

Stream selection, `-c`/`-map` spellings, `-sn`, `-ss`/`-t`/`-to`/`-itsoffset`, `-bitexact` and `-sub_charenc` (which fails like Native: the reference has no iconv) behave as described in [subtitles.md](subtitles.md). The aqtitle demuxer's `-subfps` (a rational in `[0, INT_MAX]`, default 25) sets its time base like microdvd's; on the other new demuxers it is Native's `Option subfps not found.` (exit 8). `-keep_ass_markup` applies to the vplayer, stl, pjs, subviewer1 and text decoders.

A read_header failure is Native's: `Error opening input: <reason>`, `Error opening input file <name>.` and `Error opening input files: <reason>` with the AVERROR's status (SubViewer text before the first timing line and a second RealText `<window>`: `Invalid data found when processing input`, 183; a SAMI `Start` beyond `INT64_MAX / 2`: `Not yet implemented in FFmpeg, patches welcome`, 176; an MPSub timestamp overflow: 183; a JACOsub header beyond 4095 bytes: `Cannot allocate memory`, 244). ffprobe prints `<name>: <reason>` and exits 1.

Decoding errors (the sami decoder's `&nbsp;` paragraphs, invalid UTF-8 in decoded text, failing mov_text samples) are logged (`Error decoding subtitles: ...`), drop the packet and are counted: when `errors / (decoded + errors)` (a float) exceeds `-max_error_rate`'s 2/3, the complete output is kept and the run exits with status 69 (`Decode error rate 0.75 exceeds maximum 0.666667`), as `ffmpeg_dec.c` does. This now applies to every text subtitle input.

A packet without timestamps (the AQTitle text before any marker) is copied with `of_streamcopy`'s dts estimate and `compute_muxer_pkt_fields` sets its pts from that dts; decoding it drops it (`Subtitle packets must have a pts`).

## Demuxers

All share the queue of [subtitles.md](subtitles.md) (the (pts, pos) sort, the negative-duration repair from the next start, the duplicate drop, the seek of input `-ss`), with two additions: events may be merged into the previous one (`ff_subtitles_queue_insert`'s merge: on an empty queue the data starts an untimed event with pts 0, duration 0 and pos -1), and the sort is the reference libc's unstable `qsort`, which decides the order of events with equal pts and pos (every SubViewer event has pos 0, as upstream resets `pos` on each line).

- **Relative timestamps:** `read_frame_internal` moves a pts (and the dts copied from it) above `INT64_MAX - 2^49` (libavformat's `is_relative` range) down by `RELATIVE_TS_BASE` (`INT64_MAX - 2^48`); PJS, AQTitle (`%lld`) and MPSub can reach it. The queue keeps the raw values for seeking, and ffprobe's stream start time follows `update_initial_timestamps`, which skips a relative first packet (the start time then stays unset unless a later packet qualifies).
- **sami:** SMIL chunks (`<...>` tags, closed with `>` even at the end, and the text between them) through `FFTextReader` (a UTF-8 BOM skipped, UTF-16 refused). Chunks before the first `<SYNC` form the extradata; each `<SYNC` starts an event (pts from its `Start` attribute with `strtol`, 0 without one, duration -1), later chunks are merged into it, `</BODY` ends the read. Time base 1/1000.
- **subviewer:** an optional BOM; lines of at most 2047 bytes up to their first CR/LF. Lines starting with `[` (except `[br]`) before the header ends: style lines (`[COLF]`, `[SIZE]`, `[FONT]`, `[STYLE]`) skipped, the others collected as the extradata until `[END INFORMATION]` or `[SUBTITLE]`, `[KEY]value` lines (key lower-cased, 30 bytes; value up to `]`, 127 bytes) into the format metadata (`av_dict_set`). Timing lines `h:m:s.f,h:m:s.f` (a fraction of 1, 2 or 3 digits scaled by 100, 10 or 1, `%u` fields in ints, an int duration); text lines are joined with line feeds into the event (text before any timing line is AVERROR_INVALIDDATA). Time base 1/1000.
- **subviewer1:** time base 1 s; `[DELAY]` takes the next line's `%d` as a delay in seconds for later stamps; each `[h:m:s]` is followed by a text line whose `ff_get_line` bytes are the payload with the line break replaced by a NUL (so packets usually end in a NUL byte); an empty text line sets the previous event's duration.
- **vplayer:** time base 1/100; `h:m:s.cc<c>` or `h:m:s<c>` (`%d` fields) with `c` one of `:`, space, `=`; duration -1.
- **realtext:** SMIL chunks; the `<window>` tag is the extradata with its NUL and sets the default duration (60 s, or its `duration`); each `<time>` tag starts an event (`begin` read as `h:m:s.cc`, `h:m:s`, `m:s.cc`, `m:s`, `s.cc` or an integer number of seconds; `end` kept only after `begin`), other chunks are merged (text before the first `<time>` is an untimed event). A second `<window>` is AVERROR_INVALIDDATA. Time base 1/100.
- **jacosub:** lines of at most 511 bytes; timed lines and the lines after a trailing `\` are queued whole (leading blanks and the line feed included); `#SHIFT` (the first one) and `#TIMERES` (1 to 2^32-1, else 30) directives are copied to the extradata (`#S ...`, `#T ...`, in a 4096-byte buffer); after the read every packet is timed with the final timeres and shift (`(ts + shift) * 100 / timeres`, the stamps in unsigned 32-bit arithmetic), a line whose timing does not parse from its first byte keeps pts 0. `get_shift` reproduces upstream's fall-through (a single number gives no shift). Time base 1/100.
- **stl:** time base 1/100; `hh:mm:ss:ff , hh:mm:ss:ff , text` with two-digit fields and an int duration.
- **pjs:** time base 1/10; `start,end` (64-bit) then the text between the first two quotes; events with `end < start` or a duration beyond `INT_MAX` are skipped.
- **mpsub:** `FORMAT=<fps>` (3 < fps < 100) switches to frame timing, `FORMAT=TIME` keeps seconds; each `start duration` line (decimal values in 10^-7 units through `av_sscanf`, starts relative to the previous event's end, upstream's sign handling that makes `0.5` negative) is followed by a text chunk (`ff_subtitles_read_chunk`). The time base is `1/(10^7 * fps)` reduced by the common factor of every pts and duration (upstream keeps it in an int). Overflows are AVERROR_INVALIDDATA. Codec text.
- **aqtitle:** `-->> <frame>` markers; text lines joined with line feeds into the event after the marker; the next marker sets the duration. Time base `1/subfps` (25). Codec text.

## Codecs

- **sami decoder:** every `<P>` paragraph of the packet (not `<PRE>`; `\N` between paragraphs) with tags kept for `ff_htmlmarkup_to_ass`, `<BR>` as `\N` and blank runs collapsed; a paragraph with `ID=Source` is the speaker, kept across packets and written as `{\i1}speaker{\i0}\N`; a paragraph starting with `&nbsp;` fails the packet with AVERROR(EPERM). Its buffers hold 2047 bytes (longer speakers/texts are cut). `ff_htmlmarkup_to_ass` checks `av_bprint_is_complete` before its trailing `\N` strip and blank trim (and `rstrip_spaces_buf` stops trimming once the buffer is incomplete), so a speaker or text whose conversion reaches 2048 bytes fails the packet with AVERROR(ENOMEM) (`Error decoding subtitles: Cannot allocate memory`, counted for `-max_error_rate`) even when the stripped text would fit.
- **subviewer decoder:** `[br]` and inner line feeds as `\N`, CR and a final line feed dropped.
- **realtext decoder:** tags dropped (`<br>`/`<br/>` as `\N`, an unterminated tag ends the text), blank runs as one space with leading blanks dropped, in a 4096-byte buffer.
- **jacosub decoder:** the two timing fields skipped (up to the second space); a leading word of letters or `[` is upper-cased into the directives, whose `VB/VM/VT` and `JC/JL/JR` give `{\anN}`; then up to the line feed: `\` + newline continues on the next line (blanks skipped), `~` is `{\h}`, `\~` `~`, `\n` `\N`, `\N` `{\r}`, `\I \i \B \b \U \u` italic/bold/underline on/off, `\C` and `\F` skip their next character; 511-byte buffer. `\D` and `\T` (the current date and time) are refused.
- **vplayer, stl, pjs, subviewer1 decoders:** the text decoder with `|` as a forced line break.
- All use `ff_ass_subtitle_header_default` and one dialogue per packet.

## ffprobe

`-show_streams`, `-show_format` and `-show_packets` (default and json writers, `-select_streams`) for these inputs, probed (the first 2048 bytes, a unique best score above 25) or forced with `-f`: the codec descriptors (`sami` "SAMI subtitle", `subviewer1` "SubViewer v1 subtitle", `pjs` "PJS (Phoenix Japanimation Society) subtitle", `text` "raw UTF-8 text", ...), the time bases above, `extradata_size` (the SAMI head, the SubViewer header, the RealText window with its NUL, the JACOsub directives), the SubViewer metadata as format tags, the probe score, and packets (the untimed AQTitle event shows `pts=N/A`; the stream start time is the first packet with a pts). read_header failures print `<name>: <reason>`.

## Refused

Low-score and tied probes (declare the format), UTF-16 input, the JACOsub date/time codes, plain ASCII `.txt` inputs that Native reads with the tty demuxer, av_parse_color's random colours, `-subfps 0` on aqtitle (no time base) and an untimed AQTitle event that gets a duration from a marker below -1 (libavformat would make up its pts), text streams into Matroska, these inputs into MP4/MOV/WebM, and everything [subtitles.md](subtitles.md) refuses.

## Tests

- `tests/unit/subtitles-legacy-text.test.ts`: the sscanf formats of the ports against recorded darwin-arm64 libc `sscanf` results and libavutil `av_sscanf` results for MPSub (`tests/fixtures/subtitles/legacy-format-vectors.json`, recorded by `tests/fixtures/subtitles/libc/record-legacy-formats.mjs`), the probe scores and their ordering (ties, vplayer over jacosub, the older formats), the demuxers against naive restatements (300 well-formed files per format family), the decoders against naive restatements (2000 random texts), Native-verified edge cases, backend conversions, failures and refusals, and ffprobe fields.
- `tests/unit/subtitles-legacy-qsort.test.ts`: `libcQsort` against 400 arrays sorted by the reference host's qsort (same order and comparison count, `tests/fixtures/subtitles/libc/qsort-order.c`).
- `tests/differential/subtitles-legacy-text.test.ts`: the fixtures written by `tests/fixtures/subtitles/generate.py` in up to 23 shapes, option spellings, 150 generated hostile files per format (`tests/helpers/legacy-subtitle-fuzz.ts`) in 8 shapes, declared and probed, Native's failures with the same message and status, refusals, the Node CLI launcher, and ffprobe on the fixtures and a third of the corpus in 7 option sets, forced and probed (plus the ffprobe launcher).
