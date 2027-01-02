# Text subtitle fixtures

Hand-made SRT/ASS inputs for `tests/differential/subtitles-srt-ass.test.ts` and `tests/unit/subtitles-srt-ass.test.ts`,
written byte for byte by `generate.py` (run `python3 tests/fixtures/subtitles/generate.py` from the repository root).

| File | What it exercises |
| --- | --- |
| `styled.srt` | `<i>/<b>/<u>/<s>`, nested `<font>` size/colour/face, `{\anN}`, `<br>`, unknown tags, `<<` guillemets, `{Y:..}` micro styles, braces and backslashes, leading/trailing spaces |
| `overlap.srt` | out-of-order and overlapping events, equal start times, a duplicate dropped by the demuxer |
| `bom-crlf.srt` | UTF-8 BOM, CRLF, multi-byte UTF-8, no final newline, a trailing number line kept as text |
| `malformed.srt` | leading garbage (Native cannot probe it: always `-f srt`), `.` separators, reversed and negative durations, short fields, a broken arrow, coordinates (full and partial), a numeric payload, an empty payload, hours beyond 99 |
| `spaces.srt` | a whitespace-only payload line, where the SubRip markup converter stops |
| `latin1.srt` | invalid UTF-8: dropped by the decoder, kept by stream copy |
| `nul.srt` | a NUL byte: the srt header read stops with no events |
| `styled.ass` | V4+ styles (bold/italic/underline/colour/font/size/alignment) and override tags through ass->srt, a Comment line, a zero-duration event kept in the header, an unterminated override block |
| `unordered.ass` | BOM, CRLF, V4 styles, `Marked=` layers, events out of order (ReadOrder reordering in the muxer), no final newline |
| `no-events.ass` | a header without `[Events]` (the muxer adds its Format line) and an unknown style |
| `short-style.ass` | a Style line shorter than its Format line (ass_split reads on into the next line), V4 alignment conversion, the legacy `\a` tag |
| `movtext.ass` | mov_text encoder styles (`tests/differential/subtitles-mov-text.test.ts`): a Default style that is not the first, b/i/u, `\1c`, the ignored `\c`, `\1a`, `\fn`/`\fs`, `\r` with and without a style, UTF-8 positions, `\2c`/`\2a` highlight boxes, an event that encodes to nothing |

WebVTT inputs for `tests/differential/subtitles-webvtt.test.ts` (also written by `generate.py`):

| File | What it exercises |
| --- | --- |
| `styled.vtt` | header text, NOTE/STYLE/REGION blocks (skipped), identifiers, settings after a space or a tab, `<b>/<i>/<u>` and class/voice tags, prefix-matched tags, character references, `{` and `\` escapes, inline karaoke timestamps with hours, an identifier containing `-->` |
| `unordered.vtt` | MM:SS timings, out-of-order and overlapping cues, equal start times, a duplicate with a different identifier (dropped), a cue without text, multi-line payloads |
| `bom-crlf.vtt` | UTF-8 BOM, CRLF and lone CR line breaks, tabs after the arrow, multi-byte UTF-8, no final newline |
| `timing.vtt` | `.5`-style fractions read as integers, no spaces around the arrow, a repaired negative duration, a reversed last cue, 100 hours, a broken timing that ends the read |
| `karaoke.vtt` | inline timestamps that are equal, decreasing, outside the cue or malformed, minutes above 59, nested tags, an unterminated `<` |
| `nohead.vtt` | no WEBVTT signature: it probes as SRT, and is declared `-f webvtt` in the fixture shapes |
| `nul.vtt` | a NUL byte ending a chunk, after which the read stops |
| `latin1.vtt` | invalid UTF-8: dropped by the decoder, kept by stream copy |

MicroDVD, MPL2 and LRC inputs for `tests/differential/subtitles-microdvd-mpl2-lrc.test.ts` (also written by `generate.py`):

| File | What it exercises |
| --- | --- |
| `styled.sub` | the `{1}{1}25` frame rate line, a `{DEFAULT}{}` header (bold, colour, size, font), `{y:}`/`{Y:}`, `{c:}`/`{C:}`, `{f:}`/`{F:}`, `{s:}`/`{S:}`, `{P:0}`/`{P:1}`, `{o:x,y}`, `{H:}`, the `/` marker, `|` splits, unknown, mid-line and unterminated tags, an open end, an out-of-order event, an empty text, bad tag values |
| `nofps.sub` | no frame rate line (23.976 default or `-subfps`), BOM, CRLF and lone CR, a blank second line (Native cannot probe it: always `-f microdvd`), a duplicate, a non-numeric end, an invalid line, reversed and negative frames, no final newline |
| `fps.sub` | a frame rate line after a `{DEFAULT}` line, an out-of-range fps line that stays an event |
| `styled.mpl2` | BOM, CRLF, `/`, `\` and `_` markers per line, an open end, a leading space, blanks in brackets, a reversed event, an event without text, garbage, `|` at the start and end |
| `plain.txt` | MPL2 under a `.txt` name, a duplicate, an open end |
| `tags.lrc` | metadata (ti, ar, al, by, au, re, ve, length, unknown, upper-case, empty), `offset:+250`, several stamps per line, a fraction rounding to `.100`, milliseconds, negative and out-of-range stamps, leading blanks, enhanced word times, empty lyrics, a text starting with `[`, CRLF, no final newline |
| `plain.lrc` | a timestamp first (probe score 50), a negative offset after events, a duplicate, an empty lyric |
| `offset.lrc` | `offset:` first (probe score 40) |

Legacy inputs for `tests/differential/subtitles-legacy-text.test.ts` and `tests/unit/subtitles-legacy-text.test.ts`
(also written by `generate.py`):

| File | What it exercises |
| --- | --- |
| `legacy.smi` | a SAMI head (extradata), out-of-order `<SYNC>` events, several `<P>` paragraphs, HTML tags, `<BR>`, a `<PRE>` decoy, an `&nbsp;` event (a decode error), a duplicate, a missing `Start`, a paragraph without `>` |
| `legacy-source.smi` | `ID=Source` speakers kept across events, BOM, CRLF, no head, text after `</body>` |
| `legacy.sub` | SubViewer 2: the `[INFORMATION]` header (format metadata, a replaced key, a value cut at `]`), style lines, 1/2/3/4-digit fractions, `[br]`, joined lines, reversed and out-of-order events |
| `legacy-plain.sub` | SubViewer 2 without a header: BOM, CRLF, a duplicate, no final newline |
| `legacy-ties.sub` | twelve SubViewer events at three equal times: the libc qsort order (every subviewer event has pos 0) |
| `legacy-v1.sub` | SubViewer 1: `[DELAY]`, empty text lines ending the previous event, garbage, END SCRIPT |
| `legacy-vplayer.txt` | VPlayer separators `:`/space/`=`, a bad separator, `|` breaks, braces and backslashes, CRLF |
| `legacy-latin1.vplayer.txt` | an invalid UTF-8 VPlayer event among three (a decode error under the rate limit) |
| `legacy.rt` | the RealText `<window>` (duration), an untimed first event, begin/end forms, `<br/>`, `<clear/>`, blank runs, an unterminated tag |
| `legacy.jss` | JACOsub `#TIMERES`/`#S` (extradata), directives (alignment, `[x]`, lower case), the codes, a continuation line, `@frame` stamps, a line with leading blanks (pts 0) |
| `legacy-frames.jss` | JACOsub at 30 fps after `#TIMERES 0`, a second `#S` kept in the extradata only, CRLF |
| `legacy.stl` | Spruce STL `$` settings and `//` comments, tight and loose separators, a reversed event |
| `legacy.pjs` | PJS quotes (extra, missing), a reversed event (skipped), CRLF |
| `legacy-mpsub.sub` | MPSub `FORMAT=TIME`: relative starts, `0.5` read as -0.5, long fractions, a negative start, the common-factor time base |
| `legacy-mpsub-frames.sub` | MPSub `FORMAT=25` (probe score 16: declared) |
| `legacy.aqt` | AQTitle markers, multi-line events, an empty event, an out-of-order marker, CRLF |
| `legacy-invalid.sub`, `legacy-twowindows.rt`, `legacy-huge.smi`, `legacy-mpsub-overflow.sub`, `legacy-longheader.jss` | read_header failures (AVERROR_INVALIDDATA, AVERROR_PATCHWELCOME, AVERROR(ENOMEM)) |
| `legacy-nbsp.smi`, `legacy-nbsp-few.smi` | `&nbsp;` decode errors above and below `-max_error_rate` |
| `legacy-tty-jacosub.txt`, `legacy-tty-subviewer1.txt`, `legacy-short-jacosub.txt` | plain ASCII `.txt` files over 400 bytes that Native's tty_probe (99) claims over jacosub/subviewer1 (refused unless declared), and a short JACOsub `.txt` that stays JACOsub |
| `legacy-overflow-strip.smi`, `legacy-overflow-words.smi`, `legacy-overflow-edge.smi` | SAMI ASS conversions reaching the 2048-byte buffer (AVERROR(ENOMEM) decode errors), including one that fits only after the trailing `\N` strip, and the 2047/2048-byte bound |
| `legacy-relative.pjs`, `legacy-relative-mpsub.sub`, `legacy-relative.aqt` | timestamps in libavformat's relative range, moved down by RELATIVE_TS_BASE |
| `legacy-date.jss`, `legacy-random.smi` | refused: the JACOsub date code (it also probes as VPlayer) and a random SAMI colour |

`legacy-format-vectors.json` holds darwin-arm64 libc `sscanf` results for the legacy formats and libavutil `av_sscanf`
results for the MPSub value format, recorded by `libc/record-legacy-formats.mjs`; `qsort-order.txt` holds the order
and comparison count of the host qsort on 400 arrays, recorded by `libc/qsort-order.c`.

`text-format-vectors.json` holds darwin-arm64 libc `sscanf` results for the MicroDVD/MPL2/LRC formats and libavutil
`av_sscanf` results for the LRC timestamp format, recorded by `libc/record-text-formats.mjs` (it links the pinned
reference `libavutil.a`; run it after `npm run bootstrap`).

`libc-vectors.json` holds darwin-arm64 libc results for the `sscanf` formats the ports use and for
`strtol`/`atoi`/`strtoul(16)`, recorded by the C harnesses in `libc/` (`node tests/fixtures/subtitles/libc/record.mjs`
re-records the result columns on the current host).
