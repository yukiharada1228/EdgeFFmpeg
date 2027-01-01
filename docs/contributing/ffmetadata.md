# ffmetadata muxer and demuxer, `-map_metadata` and `-map_chapters`

A port of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavformat/ffmetaenc.c` and `ffmetadec.c`, with the ffmpeg CLI metadata and chapter semantics around them. Capabilities: `muxer.ffmetadata` and `demuxer.ffmetadata` (`partial`). Target workflows, byte-identical to the pinned darwin-arm64 reference:

- `ffmpeg -i in.{mp4,mkv,webm,mp3,flac,ogg,oga,opus} -f ffmetadata out.txt` (global and chapter metadata; with `-map ... -c copy` also a `[STREAM]` section per mapped stream);
- `ffmpeg -i meta.txt -f ffmetadata out.txt` (the demuxer and muxer round trip);
- `ffmpeg -i in.mp4 -i meta.txt -map_metadata 1 [-map_metadata:s:0 1:s:0] [-metadata k=v] -c copy -bitexact out.mkv` (MP4 to Matroska H.264 stream copy with the metadata of an ffmetadata file).

Provenance: `packages/containers/NOTICE-FFMETADATA` and `packages/avformat/NOTICE-FFMETADATA`.

## Code

| File | Role |
|---|---|
| `packages/containers/src/ffmetadata.ts` | `parseFfmetadata` (ffmetadec.c read_header and find_stream_info's `compute_chapters_end`), `writeFfmetadata` (ffmetaenc.c), `ffmetadataProbeScore`. Native open failures throw `FfmetadataOpenError`; unported inputs `FfmetadataRefusal`. |
| `packages/containers/src/mp4/udta-tags.ts` | `readMp4UserDataTags` (mov.c's iTunes `ilst` text items, `trkn`, `disk`) and `mp4CreationTimeString` (`mov_metadata_creation_time` + `ff_dict_set_timestamp`); the MP4 demuxer exposes them as `info.metadata.userDataTags`. |
| `packages/avformat/src/metadata-mapping.ts` | The CLI layer: `copyMeta` (copy_meta/copy_metadata/copy_chapters), `addMetadata` (of_add_metadata), `identifyMuxer` (mux.c's "encoder"), `-map` parsing and the scoped stream specifiers. |
| `packages/avformat/src/metadata-sources.ts` | The metadata model (global, stream and chapter dictionaries, start time) of each input demuxer, with lazy refusals for what cannot be read byte for byte. |
| `packages/avformat/src/ffmetadata-output.ts` | The `-f ffmetadata` route and `routeFfmetadataInput`, which sends an ffmetadata second input to the Matroska copy route (`matroska-mp4.ts`) and refuses it elsewhere. |

Both routes are dispatched from `createMediaBackend` before every other route: any `-f ffmetadata`/`.ffmeta` output, and two-input commands with a Matroska or MOV-family output whose inputs are declared or probed (`;FFMETADATA`) ffmetadata.

## Demuxer

- **Lines.** `read_line_to_bprint_escaped`: a line ends at a CR, LF or NUL whose previous byte is not a backslash (the previous *byte*: after an escaped backslash a real line end is taken as escaped, so `a=x\\` swallows the next line); CRLF is one end; escapes are kept. `get_bprint_line` skips lines starting with `;` or `#` and empty lines until end of file, so a comment that ends the file without a line end is read as a tag.
- **Sections.** `[STREAM]` (exact line) adds an `AVMEDIA_TYPE_DATA` stream whose dictionary receives the following tags; `[CHAPTER]` reads a chapter; other lines are tags for the current dictionary.
- **Chapters.** `read_chapter` reads with `get_line` (escapes kept, 255 bytes, no CR handling): `TIMEBASE=%d/%d` (darwin `sscanf`: `strtoimax` narrowed to int, so `1/4294967297` is `1/1`; one conversion keeps the 1/1000000000 denominator; a nonzero return, including EOF's -1, consumes the line), `START=%lld` (saturating; otherwise `Expected chapter start timestamp, found L.` and the previous chapter's end or 0), `END=%lld` (otherwise `Expected chapter end timestamp, found L.` and AV_NOPTS_VALUE). An end before the start is `avpriv_new_chapter`'s NULL: `Chapter end time E before start S`, then `Error opening input: Cannot allocate memory` (status 244). `s->duration` is the last chapter's end; `compute_chapters_end` gives open chapters the next later start (sorted by start, then id) below `max_time`, else `max_time`, else their start.
- **Tags.** `read_tag`: the first unescaped `=` splits key and value, `unescape` drops backslashes; `av_dict_set` without `MATCH_CASE` replaces a key case-insensitively by moving the last entry into its slot and appending. Lines without `=` are ignored.
- **Refused.** Chapter time bases with a zero or negative numerator or denominator (Native would carry them into undefined rescaling).

## Muxer and CLI

- **Output.** `;FFMETADATA1`, global tags, a `[STREAM]` section per output stream, `[CHAPTER]` sections with `TIMEBASE=num/den`, `START`, `END`; `=`, `;`, `#`, `\` and newline get a backslash.
- **Streams.** The muxer is AVFMT_NOSTREAMS with no default codecs, so there are no automatic streams (an explicit subtitle codec, `-c:s`, would auto-map a subtitle stream: refused). Explicit `-map file[:spec][?]` streams (index, `v V a s d t`, `type:index`) are stream copied; `-vn/-an/-sn/-dn` drop mapped streams of their type; `Stream map '' matches no streams.` and `Invalid input file index: N.` fail with status 234. Every mapped stream must resolve to `copy` (the last matching `-c`/`-codec`/`-acodec`/`-vcodec`/`-scodec`).
- **copy_meta.** `-map_metadata[:outspec] file[:inspec]` in order (`g`, `s[:spec]`, `c[:N]`, `p[:N]`; a negative file only sets the manual flags, and with an empty output specifier makes global, stream and chapter metadata all manual), then chapters (`-map_chapters N`, or the first input that has chapters, shifted by that input's start time as `ts_offset`), then the default global copy from input 0 without `creation_time`, `company_name`, `product_name`, `product_version`, then the default stream copies. Native's fatal messages are reproduced with status 234: `Invalid input file index N while processing metadata maps`, `Invalid metadata type X.`, `Invalid metadata specifier X.`, `Invalid chapter|program index N while processing metadata maps.` (the output has no chapters yet at that point), `Stream specifier S does not match  any streams.`, `Invalid input file index N in chapter mapping.`. Specifiers are parsed only against existing streams, as `check_stream_specifier` does.
- **-metadata.** `-metadata[:g|s[:spec]|c[:N]|p[:N]] key=value` after copy_meta; an empty value deletes; `No '=' character in metadata string X.`, `Invalid chapter index N in metadata specifier.`, `Invalid program index N in metadata specifier.`. Command-line strings are written as their UTF-8 bytes.
- **mux.c.** `encoder` is set to `Lavf63.1.102` (deleted under `-bitexact` or `-fflags +bitexact`), then every `encoder-` key is deleted with `av_dict_get`'s resume-after-the-slot iteration, which skips the entry moved into a deleted slot.

## Input metadata

| Input | Global | Streams | Chapters |
|---|---|---|---|
| ffmetadata | tags | `[STREAM]` data streams | `[CHAPTER]` sections, start time 0 |
| MP4/ISO BMFF | `major_brand`, `minor_version`, `compatible_brands`, mvhd `creation_time`, then the udta iTunes items (text keys of `mov_read_udta_string` with `;`-joined repeats, `track`/`disc` from `trkn`/`disk`) | mdhd `creation_time` and `language`, `handler_name`, the video compressor name as `encoder` | none (a udta outside the scoped shape may hold `chpl`: refused when chapters could be copied from it) |
| Matroska/WebM | Info title, MuxingApp as `encoder`, global Tags | language (not `und`), title, track Tags | refused when present |
| MP3 | ID3v2/ID3v1 tags (exact bytes) | the LAME/Lavc encoder tag | none (CHAP/CTOC are refused by the demuxer) |
| FLAC | Vorbis comments | audio (empty) | CHAPTERxxx comments, 1/1000, ends from the STREAMINFO duration |
| Ogg | empty | Vorbis/Opus/FLAC comments | none (CHAPTERxxx refused by the demuxer) |

Metadata that the port cannot reproduce exactly is refused only when it would be used: QuickTime (`qt  `) or ftyp-less MP4 metadata, MP4 udta shapes other than one iTunes `meta` (`hdlr` mdir + `ilst`) with the scoped items (custom `----` items such as `iTunSMPB`, `covr`, `chpl`, QuickTime string atoms, binary or integer data types, several `data` boxes), track udta, creation times before 1970 or after 9999, non-ASCII compressor names, Matroska strings that are not valid UTF-8 and Matroska chapters, FLAC CUESHEET blocks, deferred comments and chapters without a total sample count, and `-map` of Matroska attachments or metadata tracks, FLAC attached pictures and Ogg skeleton streams. A Matroska string that started with a UTF-8 BOM is read without it by the Matroska demuxer's `TextDecoder` (a limitation of that demuxer).

## Matroska and MP4 outputs

`matroska-mp4.ts` applies the same copy_meta/of_add_metadata/mux.c sequence (Matroska output requires `-bitexact`): the output stream dictionaries give the TrackLanguage (`language`, `und` when absent or empty), the TrackName (`title`) and the track Tags; the global dictionary gives the Info Title and global Tags. An ffmetadata file may be its second input. Copied chapters are refused (`The Matroska muxer port does not write chapters yet; use -map_chapters -1`), as are `creation_time` (DateUTC), keys the Matroska muxer port refuses and non-UTF-8 values, all before the output opens. MOV-family outputs (`mp4`, `mov`, `ipod`, `3gp`, `3g2`, `psp`) with an ffmetadata input are refused: the port's mp4/mov muxer writes no udta metadata or chapters.

## Tests

- `tests/unit/ffmetadata.test.ts`: naive restatements of the writer's escaping, the dictionary's swap-with-last semantics, the `encoder-` sweep and `compute_chapters_end`, parser edge cases (CR/CRLF, escaped line ends, duplicate keys, chapter fallbacks, narrowing, saturation), copy_meta/of_add_metadata flags and failures, the MP4 iTunes item reader, and route refusals that open no output.
- `tests/differential/ffmetadata.test.ts`: every command is compared byte for byte with the pinned reference (API, and a sample through the Node CLI launcher): ffmetadata round trips, all input demuxers with and without `-bitexact` and `-map 0 -c copy`, every committed MP3/Matroska/WebM/MP4/M4A/Ogg fixture (or its refusal), the metadata/chapter mapping and `-metadata` matrix with Native's failures, the Matroska copy route, and the timed backend's refusal.
