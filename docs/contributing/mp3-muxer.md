# MP3 muxer (`-f mp3`, `.mp3`)

This is a port of pinned FFmpeg 9.0.2 `libavformat/mp3enc.c` and `libavformat/id3v2enc.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). It handles MPEG audio layer III stream copy, for example `ffmpeg -i in.mp3 -c copy -write_id3v1 1 out.mp3` or `ffmpeg -i in.ts -vn -c:a copy out.mp3`. Output files are byte-identical to the pinned reference. Nothing is decoded or encoded, and the reference build has no MP3 encoder.

Provenance is in `packages/avformat/NOTICE-MP3-MUXER`. The code is in these files:

| File | Contents |
|---|---|
| `packages/avformat/src/mp3-mux.ts` | The muxer: `Mp3Muxer` (the Xing/Info frame, packet accounting, the trailer), `writeId3v2`, `id3v1Tag` and `crc16AnsiLe`. It does no I/O. |
| `packages/avformat/src/mp3-output.ts` | The route: command checks, AVOptions, stream selection, the output metadata, `of_streamcopy` and the two-pass write. |
| `packages/avformat/src/ffprobe/dict.ts` | `AVDictionary` semantics over byte strings, shared with ffprobe. |

## Routes

The output format is `-f mp3`, or an `.mp3` name without `-f`. The extension match ignores case, as `av_match_ext` does. It is dispatched right after the MPEG-TS output route in `createMediaBackend`.

There are two sources:

- **MP3 files.** The input is declared `-f mp3`, or undeclared and accepted by the mp3 probe (`acceptMp3Input`). It uses the existing demuxer in `packages/containers/src/mp3.ts` unchanged, including its packets, skip side data, tags, stream `encoder` tag and ReplayGain.
- **MPEG-TS.** The input is declared `-f mpegts`, or undeclared with a positive `mpegts` probe score. It uses the existing `MpegTsInput` with its `find_stream_info` codec parameters, and `createTimestampFixer` supplies `dts_est`.

Undeclared MP4/MOV inputs (`ftyp` first) and Matroska inputs are refused by name, because their demuxers do not read MPEG audio tracks yet. Every other input is refused before any output.

## What is ported

### `mp3_init` and `mp3_write_header`

`mp3_init` checks, in order:

- the ID3v2 version (0, 3 or 4);
- exactly one `mp3` audio stream;
- only audio and video streams.

These fail with Native's logged line, then `Could not write header (incorrect codec parameters ?): Invalid argument` and exit 234:

- MP1/MP2 files;
- MP2 in MPEG-TS;
- two mapped audio streams.

The ID3v2 tag is written with `ff_id3v2_start`, `write_metadata` and `ff_id3v2_finish`:

- The metadata is converted with `ff_id3v2_34_metadata_conv` (`ff_metadata_conv` rebuilds the dictionary with `MULTIKEY|DEDUP`). Version 3 then applies `id3v2_3_metadata_split_date`: `date` becomes `TYER`, plus `TDAT` for `YYYY-MM-DD`, and every entry is set again with flags 0. Version 4 applies `ff_id3v2_4_metadata_conv` instead (`date` becomes `TDRC`).
- Keys found in `ff_id3v2_tags` or in the version's table are written as text frames. Keys starting with `id3v2_priv.` become PRIV frames with `\xXX` escapes, and an invalid escape fails with Native's message. Every other key becomes a TXXX frame.
- Version 4 writes UTF-8 (encoding 3) with sync-safe frame sizes.
- Version 3 writes plain 32-bit sizes, and ISO-8859 when all strings are ASCII. Otherwise it writes UTF-16LE with a BOM through `avio_put_str16le`: invalid UTF-8 is skipped with its logged error, code points above U+FFFF become surrogate pairs, and stopping at a consumed NUL is handled.
- The tag ends with 10 bytes of padding (the default `metadata_header_padding` of -1).

`s->metadata` is converted in place, so the ID3v1 writer sees the frame ids. With `-id3v2_version 0` it sees the generic keys, and only `comment` can match.

### `mp3_write_xing` and `mp3_update_xing`

- **The dummy header.** MPEG version and sampling index come from `ff_mpa_freq_tab`. The bit rate is the index closest to the stream's `codecpar` bit rate, raised until the frame holds the 156-byte tag at `xing_offtbl[lsf][mono] + 4`.
- **The frame.** It holds `Xing` with flags 0x0f, zero counts, a linear TOC, the 9-byte encoder string, the LAME fields and zero fill.
- **The encoder string.** It comes from the output stream's `encoder` metadata. This is the input stream's LAME/Lavc tag unless `-map_metadata -1` or `-metadata:s` changes it. `Lavc libmp3lame` becomes `Lavf lame`, and a missing value gives `Lavf`.
- **Packet accounting** (`mp3_write_audio_packet`):
  - The variable bit-rate flag comes from each header's bit rate.
  - `mp3_xing_add_frame` fills lame's 400-entry bag table, halving it when it is full.
  - The audio size and running `AV_CRC_16_ANSI_LE` are updated.
  - Delay and padding come from `AV_PKT_DATA_SKIP_SAMPLES`. The first nonzero delay is `skip - 529`. The padding is `discard + 529` for a packet with side data and 0 for one without.
  - Packets shorter than 4 bytes are written but not counted. An invalid header is counted and logged as a warning.
- **The trailer** (`mp3_update_xing`):
  - `Info` replaces `Xing` for constant bit rates.
  - It writes the frame count, the byte count and the TOC (`256 * bag[j] / size`, capped at 255).
  - ReplayGain comes from the stream's coded side data: the peak through `av_rescale(peak, 1 << 23, 100000)`, and the track and album gain words.
  - Delay and padding are clamped to 4095, with Native's warnings.
  - It writes the music length, the music CRC and the tag CRC over the first 190 bytes of the frame.

Native writes an empty Xing frame, then seeks back at the trailer. Here a first pass over the packets computes the final frame before the output opens, and the file is written once, in order. The write pass checks that it sees the same packets.

### `id3v1_create_tag`

With `-write_id3v1 1`, the tag is built from `TIT2`, `TPE1` and `TALB`, a year from `TYER`, `TDRC` or `TDAT`, then `comment`, `TRCK` and `TCON`:

- Each field is copied with `av_strlcpy` at its overspecified size, in upstream's order, so the comment's NUL lands under the track bytes.
- The track is `atoi`, narrowed to a byte.
- The genre is matched case-insensitively against `ff_id3v1_genre_str`, and is 255 when unknown.
- No tag is written when no field matched.

### AVOptions

- `-id3v2_version` is `AV_OPT_TYPE_INT` in [0, 4]. It is evaluated with `av_expr` over the `default`, `max`, `min`, `none` and `all` constants, range-checked, then rounded with `llrint`. A value outside the range fails with `Value %f for parameter 'id3v2_version' out of range [0 - 4]` and `Result too large` (exit 222). A parse failure fails with `Invalid argument` (exit 234).
- `-write_id3v1` and `-write_xing` parse as `set_string_bool`, the same parser as the adts muxer.
- Repeated keys follow `av_dict_set`'s move-last-into-slot order, and `av_opt_set_dict2` stops at the first invalid entry.

### The CLI layer

- **Encoder selection.** Without `-c:a copy`, Native fails with `Automatic encoder selection failed Default encoder for format mp3 (codec mp3) is probably disabled. Please choose an encoder manually.` (exit 8). `-c:a libmp3lame`, `mp3`, `libshine` and the other MP3 names give `Unknown encoder '<name>'` (exit 8). Encoders that exist in the build are refused as not implemented.
- **Stream selection.** `map_auto_video` queries the muxer's PNG video codec, which `query_codec` answers with `APIC`, so only attached-picture streams are chosen automatically. MPEG-TS video is therefore not selected by `-c copy`. `map_auto_audio` picks the audio stream, and automatic choice among several MPEG-TS audio streams is refused with `use -map`. `-map`, `?` maps, `-vn` and `-an` are accepted. No stream gives `Output file does not contain any stream` (exit 234).
- **Metadata** (`copy_meta`, `copy_metadata`, `of_add_metadata`):
  - The default copies the input's global metadata with `DONT_OVERWRITE`, then removes `creation_time`, `company_name`, `product_name`, `product_version`, and `duration` when `-t` is given.
  - `-map_metadata 0` copies without those removals. `-map_metadata -1` disables the global and stream copies.
  - Stream metadata is copied by default.
  - `-metadata key=value` goes to the global dictionary (no specifier, or `:g`) or the audio stream (`:s`, `:s:a`, `:s:0`, `:s:a:0`). An empty value deletes the key. A missing `=` fails with Native's message (exit 234).
- **`init_muxer`.** Without bitexact, `encoder` is set to `Lavf63.1.102`, replacing an input `encoder`/`TSSE` in the swapped slot. `-bitexact` or `-fflags +bitexact` deletes it. `encoder-*` keys are then deleted the way Native's loop does, which skips an entry swapped into a removed slot.
- **Packet selection.** `ts_offset` is `-start_time`. `dts_est` is `av_rescale_q(dts)` for MP3 files, and comes from `ist_dts_update` for MPEG-TS. Then `of_streamcopy` applies: output `-t` ends the stream at `dts_est >= -t + -ss`, output `-ss` drops packets before `dts_est >= -ss`, and `copy_prior_start` -1 skips the `ts_copy_start` check. `-frames:a` limits the packet count.

## Differences from Native

- **No empty files.** Native opens the output before `avformat_write_header`, so its header and option failures leave a 0-byte file. Here the status and message match, Native's logged lines are reported as diagnostics before the final message, and no file is created.
- **Refused before any output (exit 1):**
  - encoding with an encoder the build has (`aac`, `mp2`, `flac`, ...);
  - attached pictures, meaning any selected video stream. Explicitly mapped MPEG-TS H.264 makes Native fail in `ff_id3v2_write_apic` (`No mimetype is known`) after writing a partial file;
  - pipe and other non-seekable outputs (Native writes no Xing frame there);
  - input `-ss`/`-sseof`/`-t`/`-to`/`-itsoffset` (the mp3 demuxer does not seek), and output `-to`;
  - `-metadata_header_padding`;
  - chapter and program metadata specifiers, and `-map_metadata` other than `0` and `-1`;
  - `creation_time` in the output metadata (`ff_standardize_creation_time` is not ported);
  - inputs whose stream bit rate Native averages over its probing window (the mp3 demuxer reports none), unless `-write_xing 0`;
  - outputs of 2 GiB or more (the muxer's int32 counters);
  - MP4/MOV, Matroska and other inputs;
  - more than one input or output, and other options.
- **Not ported:** attached pictures (`ff_id3v2_write_apic` and the audio queue), chapters (CTOC/CHAP frames; the mp3 demuxer refuses chapters), the non-seekable path and the `FILTER_VBR_HEADERS` build option, which is off upstream.

## Evidence

`tests/differential/mp3-muxer.test.ts` compares complete files with the pinned reference through the backend API on the Node filesystem. 231 commands are byte-identical, and 3 more also match through the Node CLI launcher:

- **MP3 fixtures:** all 29 `tests/fixtures/mp3` files with the defaults. These cover CBR/VBR/ABR, mono, MPEG-2 and 2.5 rates, CRC, ID3v2/ID3v1/APE tags, the LAME tag with ReplayGain, VBRI and truncated final frames.
- **Option sets:** 5 inputs with 10 option sets each (`-id3v2_version 3/0`, ID3v1 with each version, `-write_xing 0`, `-bitexact`, `-fflags +bitexact`, `-map_metadata -1/0`), plus expressions (`1+2`, `default`, `min`, `3.4`), repeated keys and 5 boolean spellings.
- **Metadata:** 14 `-metadata` sets, each with ID3v2.4 and 2.3 and with and without ID3v1. They cover generic keys, Unicode (UTF-16 surrogates), dates, long fields, genres, tracks, PRIV escapes, the `encoder`/`encoder-*` removal and its skip, case duplicates and deletion. There are also 6 stream `encoder` strings and merges with input tags.
- **Packet selection:** output `-t`, `-ss`, `-ss -t`, `-frames:a` and `-t 0` on 4 inputs (CBR, VBR, MPEG-2 mono, MPEG-2.5).
- **MPEG-TS:** 6 inputs with `-vn -c:a copy`, `-map 0:a` and plain `-c copy`, plus declared input, `-t`, `-ss -t`, `-frames:a` and metadata.
- **Long streams:** 4 streams over 800 frames (the bag table halving), built by Native from looped fixtures: CBR, VBR, MPEG-2 LSF and MPEG-2.5. Each is also run with 4 KiB writes and with `-t`.
- **Spellings:** 11 command spellings.
- **Native failures (21),** each with the same message, status and logged line, and no output file: encoder selection (4), MP1/MP2 files and MPEG-TS MP2 (4), two audio streams, ID3v2 versions 1 and 2, 3 range and 1 parse failure for `-id3v2_version`, 4 boolean failures, no stream, and metadata without `=`.
- **Refusals:** 10 named refusals before any output.

`tests/unit/mp3-muxer.test.ts` checks the port against independent restatements:

- a bitwise CRC-16/ARC;
- a hand-assembled ID3v2.4 tag;
- UTF-16 frames with surrogates and invalid UTF-8;
- PRIV escapes;
- a field-by-field ID3v1 tag;
- a restated `VbrTag.c` bag table and TOC over 1300 frames, with music length, CRCs and delay/padding;
- VBR, ReplayGain, encoder strings, invalid and short packets, and the MPEG-2 mono offset;
- the metadata order through `copy_meta` and `init_muxer`;
- the preflight refusals and AVOption parsing.
