# URL protocols: data, md5, concat, subfile

The `data:`, `md5:`, `concat:` and `subfile` protocols are adapted from pinned FFmpeg 9.0.2 `libavformat/data_uri.c`, `md5proto.c`, `concat.c` and `subfile.c`, with the parts of `avio.c` that open protocol URLs (`url_find_protocol`, `url_alloc_for_protocol`, `ffurl_open_whitelist`, `ffurl_connect`) and `libavutil/base64.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avformat/NOTICE-URL-PROTOCOLS`; the code is `packages/avformat/src/url-protocols.ts`.

## Where it runs

`withUrlProtocols` wraps `createMediaBackend` and `createTimedVideoBackend`, outside the filter-file loader. So every runtime that runs those backends gets the protocols: the `FFmpeg` API, the Node CLI launcher (`tools/cli/run.mjs`), and Workers with R2. Before any backend code runs, `resolveUrlProtocols`:

- opens each `data:`, `concat:` and `subfile` input the way `ffurl_open_whitelist` does, then swaps its URL for a virtual path `/edge-ffmpeg-protocol-input-<n>[.<ext>]`. The `<ext>` is the extension `av_match_ext` sees in the whole URL. A read handle backs the path, so the demuxers that probe by content or extension read it like a plain file.
- swaps each `md5:` output for `/edge-ffmpeg-protocol-output-<n>`. A write handle backs that path: it hashes what the muxer writes and writes the digest when the output is committed.
- maps the backend's output list back. An `md5:` output shows up as its digest file, or is dropped when the digest goes to standard output.

Inputs declared `-f lavfi` are never treated as URLs, since the graph is not a file. Commands with no protocol URL pass through unchanged.

## Protocol details

### `concat:`

- `concat:a|b|...` splits at `|`, and a run of separators counts as one split. An empty URI, or an empty first node, fails with ENOENT.
- Each node opens with the whitelist it inherits. The default is `concat,file,subfile`.
- The nodes sit end to end and form one seekable input whose size is the sum of the node sizes.
- A node can be a plain absolute virtual path, a `file:` URL, a nested `subfile` or a nested `concat:`.

### `subfile`

- The option string `subfile,<sep>key<sep>value<sep>...<sep><sep>:url` works with any separator character.
- Pairs are read until an empty key. A repeated key overrides the earlier one.
- The text that remains is glued to `subfile` and then `subfile:` is stripped. So `subfile,,start,1,end,2,,/x` names the file `subfile/x`.
- `-start` and `-end` before `-i` are applied after the URL options, as `av_opt_set_dict` walks the dictionary that fftools' `av_dict_set` builds. A repeated key keeps only its last value (`-start -1 -start 0` succeeds), and the key set last is applied last (`-end -3 -start -2 -end 3` reports the `start` error).
- `end 0` means the end of the input. `end <= start` fails with `end before start`.
- The inner URL inherits the whitelist, which defaults to `file`. So `subfile:concat:...` fails with Native's whitelist error, but a subfile inside `concat:` may read `concat:`.
- Values must be plain decimal integers.

### `data:`

- The rules follow `data_open`:
  - A `,` delimiter is required.
  - The first header field must contain a `/`.
  - An option turns on base64 when `av_strncasecmp(opt, "base64", len)` matches. That means any case-insensitive prefix works, including the empty option between `;;`. An option after a trailing `;` is never visited.
- The payload is literal: no percent-decoding, as in upstream.
- `av_base64_decode` writes at most `3*(n/4)+1` bytes, so unpadded input is truncated. Decoding stops silently at `=` or the end of the string. Any other character outside the alphabet fails with INVALIDDATA.

### `md5:`

- The digest is the lowercase hex MD5 of every byte the muxer writes, followed by a newline.
- It is written when the output closes, to the target virtual file. The target is opened only then, and always truncated: fftools' overwrite prompt covers file URLs only, so `-n` still replaces it. A `file:` prefix on the target is stripped.
- With no target, the digest becomes a `protocol-stdout` diagnostic, where Native prints it to standard output.
- `-f null` opens no file, so nothing is written.

## Native failures reproduced

For each failure below, the diagnostics hold Native's log lines without the `[ctx @ 0x...]` prefix. The final message is `Error opening input: <av_err2str>` (or `Error opening output <url>: <av_err2str>`), and Native's exit status is kept.

| Failure | Status |
|---|---|
| `No ',' delimiter in URI`, `Invalid content-type '...'` | 234 |
| `Invalid base64 in URI` | 183 |
| `Protocol '<p>' not on whitelist '<list>'!` | 234 |
| `Impossible to open the '<p>' protocol for reading` (md5, tee, icecast, prompeg as inputs; also nested) | 251 |
| `Impossible to open the '<p>' protocol for writing` (data, concat, subfile as outputs) | 251 |
| `Protocol not found` (unknown scheme inside concat/subfile) | 8 |
| `Key '<k>' not found.` / `Error parsing options string <opts>` | 234 |
| `Value -N.000000 for parameter '<k>' out of range [0 - 9.22337e+18]` in the URL (N is the `%f` of the value's double, so values beyond 2^53 round) | 234 |
| The same value given with `-start`/`-end`, plus `Error setting option <k> to value <v>.` | 222 |
| `end before start` | 234 |
| `file,<opts>` (the file protocol rejects option strings) | 234 |
| Missing, non-directory and permission-denied inner files | 254 / 236 / 243 |

## Refused (explicit error before any output)

- **`data:` payloads over 32768 bytes, and payloads that are not RIFF/WAVE or ISO BMFF (`ftyp`) files.** Native reads `data:` with no `url_seek` and no size. Once a payload no longer fits the 32768-byte AVIOContext buffer, Native's WAV/MP4 output differs from the file output (swept at the exact boundary). MP3 differs at every size, because the Xing/size duration check sees an unsized input. `-f` other than wav or the mov family is refused too. Native reports status 183 when it cannot probe an unrecognized text payload; Edge refuses such payloads instead.
- **`md5:` with a muxer whose bytes depend on seeking.** Only these are accepted: crc, framecrc, framemd5, framehash, hash, md5, streamhash, rawvideo and the raw PCM muxers. The rest (wav, mp4, mp3, flac, matroska, au, aiff, ...) are refused, because on Native they write their non-seekable layout or fail. `md5:` without `-f`, and nested-protocol or relative targets, are refused as well.
- **Subfile shapes.**
  - Subfile windows that start at or after the end of the input.
  - Windows whose explicit end lies past the end of the input: Native reports the requested end as the size while reads stop at EOF.
  - Values written as `av_expr` expressions, hex, floats or SI suffixes, and values above 2^53.
  - `-start:<spec>`.
  - `-start`/`-end` on outputs or on non-subfile inputs. Native prints `Option start not found.` and exits with status 8 after opening the input.
- **Inner file paths.** Relative paths, paths with `.`/`..` components and directories are refused: the VFS has no host working directory.
- **Top-level protocols that are not ported.** `concatf:`, `crypto:`, `cache:` and `async:` are refused. `-f concat` and `-f image2` over a protocol are refused as well.
- **ffprobe.** Protocol URLs keep their existing refusal there.

## MP3 demuxer change

The sweep over joined tagged MP3 files turned up a silent divergence. The demuxer ended the stream at any ID3v1/APE tag, even when more frames followed. Native excludes only the tags at the end of the file and resyncs past a tag in the middle. The demuxer now refuses an ID3v1/APE tag followed by more frames as junk between frames. Tags at the end still end the stream as before.

## Evidence

- `tests/unit/url-protocols.test.ts`:
  - independent restatements of `av_base64_decode` (24000 cases), `data_open`'s header walk and the subfile option string, each checked against randomized inputs;
  - concat/subfile layout checked against byte slicing;
  - md5 output checked against `node:crypto`;
  - whitelists, capabilities, nesting and refusals.
- `tests/differential/url-protocols.test.ts`: byte-exact comparisons against the pinned Native `ffmpeg`:
  - `concat:` over WAV, every MP3 fixture, joined MP3 pairs, a 72-command joined-tag sweep (identical bytes or the demuxer refusal) and MP4/AAC;
  - `subfile` windows of WAV/MP3/MP4 embedded in larger files, through URL options and `-start`/`-end`;
  - `data:` WAV/MP4 payloads up to the 32768-byte boundary, with every base64 option spelling;
  - `md5:` digests of twelve muxers over file, concat, data and subfile inputs, plus standard output, `-n` and `-f null`;
  - rawvideo through filters on the media and timed backends, and the Node CLI launcher;
  - the Native failures with matching log lines and statuses, and the refusals.
- `tests/workers/url-protocols-r2.test.ts`: `concat:`, `subfile`, `data:` and `md5:` on workerd with R2 inputs and staged R2 outputs, compared with Native bytes; failures and refusals leave no staged objects.
