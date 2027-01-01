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

`libc-vectors.json` holds darwin-arm64 libc results for the `sscanf` formats the ports use and for
`strtol`/`atoi`/`strtoul(16)`, recorded by the C harnesses in `libc/` (`node tests/fixtures/subtitles/libc/record.mjs`
re-records the result columns on the current host).
