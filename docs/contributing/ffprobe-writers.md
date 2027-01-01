# ffprobe writers and -show_entries

The ffprobe port (`packages/avformat/src/ffprobe/`, see [ffprobe entry point](ffprobe.md)) prints through every FFmpeg 9.0.2 text writer except mermaid, and selects entries with `-show_entries`. Sources: `fftools/textformat/tf_compact.c` (compact and csv), `tf_flat.c`, `tf_ini.c`, `tf_xml.c` next to the existing `tf_default.c`/`tf_json.c` in `textformat.ts`, and `fftools/ffprobe.c`'s section table and entry selection in `sections.ts`. Licensing: `packages/avformat/NOTICE-FFPROBE`.

## Writers

| `-of` | Private options (aliases, defaults) |
|---|---|
| `default` | `nokey`/`nk` (0), `noprint_wrappers`/`nw` (0) |
| `compact` | `item_sep`/`s` (`\|`), `nokey`/`nk` (0), `escape`/`e` (`c`), `print_section`/`p` (1) |
| `csv` | as compact, defaults `,`, `nokey=1`, `escape=csv` |
| `flat` | `sep_char`/`s` (`.`), `hierarchical`/`h` (1) |
| `ini` | `hierarchical`/`h` (1) |
| `json` | `compact`/`c` (0) |
| `xml` | `fully_qualified`/`q` (0), `xsd_strict`/`x` (0) |

- The option string is parsed like `avtext_context_open`: `av_dict_parse_string(args, "=", ":", 0)` with `av_get_token` quoting and escapes and case-insensitive duplicate keys (last wins, swap-with-last order), then `av_opt_set` in dictionary order. Booleans follow `set_string_bool` (`auto` and values outside 0..1 fail). Native's failures are reproduced with exit status 1 and no stdout: `Failed to parse option string`, `Failed to set option`, `Unable to parse ... as boolean`, `Item separator '...' specified, but must contain a single character` (compact, csv, flat) and `Unknown escape mode`. The context pointer in `[writer @ 0x...]` is printed as `0x0`.
- Escaping, per writer: compact `c` mode (`\b \f \n \r \\` and the separator), `csv` mode (RFC 4180 quoting), `none`; flat values (`\n \r \\ " \` $`) and keys (non-alphanumerics to `_`, string fields only); ini (`\b \f \n \r \t`, `\` before `\ # = :`, other control bytes as `\x00HH`, string fields only); xml attributes (`& < > "`).
- Layout quirks kept literally: compact nested and typed sections continue the parent line and copy its `nb_item`, and the per-level `nested_section` flags of compact and default are never reset; ini writes a blank line before any section whose parent already has items (including empty arrays); flat and ini number array elements by the parent's `nb_item`; xml opens plain sections as `<name ` and closes them with `/>` or `>`, uses `%*c` indentation, and separates the root's children with blank lines.
- String validation: tags and filenames (`PRINT_STRING_VALIDATE`) replace invalid UTF-8 with U+FFFD; for xml the control bytes XML forbids are invalid too (`AV_UTF8_FLAG_EXCLUDE_XML_INVALID_CONTROL_CODES`). Optional fields (`N/A`, `unknown`) print in default, compact, csv, flat and ini and are omitted by json and xml.
- Typed sections (stream and packet `side_data`) carry the side data name as their type: compact prefixes `side_datum/replay_gain:`, xml writes `type="Replay Gain"`.

## -show_entries

- `section[=key,key...][:section...]`, tokenised with `av_get_token`. Each name marks every section whose name or unique name matches (`stream` also marks the program and stream-group streams, `tags` every tags section, `disposition` every disposition section); a bare name selects all entries of the section and its children; `=` with keys selects those keys (matched case-insensitively); `=` without keys selects nothing. Later options override earlier ones section by section (`-show_streams -show_entries stream=index` narrows the stream keys, the reverse restores them).
- Sections print when they or a descendant are selected (`check_section_show_entries`), so `stream=...` also prints the `programs` and `stream_groups` arrays. Stream dispositions and tags print only when selected (one flag for streams, program streams and stream-group streams, as in Native).
- `-show_programs` and `-show_stream_groups` are accepted. No ported demuxer creates stream groups, so that array is always empty. Inputs without programs print an empty programs array. MPEG-TS prints its PAT program (`program_id`, `program_num`, `nb_streams`, `pmt_pid`, `pcr_pid`, the program streams); its tags (the SDT `service_name`/`service_provider`, which need the DVB character-set conversion) are not modelled, so any request that would print program tags on MPEG-TS is refused.
- An unknown name fails like Native: `No match for section '...'` and `Failed to set value '...' for option 'show_entries': Invalid argument`, exit status 1.

## Refused

Selections that imply frame, subtitle (frame listing), chapter, error, program-version, library-version or pixel-format sections (a bare `-show_entries tags` implies frames and chapters), packet selections outside the `-show_packets` scope (Ogg, text subtitles, raw H.264), MPEG-TS program tags, `-show_frames`, `-show_data`, `-show_data_hash`, `-read_intervals`, the AVTextContext `string_validation`/`sv`/`string_validation_replacement`/`svr` options, and the `mermaid`/`mermaidhtml` writers (the pinned Native ffprobe crashes with SIGSEGV on them). Each refusal exits 1 with an empty stdout and a reason on stderr.

## Evidence

- `tests/differential/ffprobe-writers.test.ts`: over 2000 command lines compared with the pinned Native ffprobe (stdout bytes, exit status, stderr with heap addresses normalised) on the Node filesystem and an in-memory filesystem with 1000-byte reads, plus the Node CLI launcher and 20 refusals where Native succeeds.
- `tests/unit/ffprobe-writers.test.ts`: hand-written expectations for a fixed section tree in every writer, naive per-byte restatements of the escapes, option parsing and failures, `av_get_token` and the section selection.
