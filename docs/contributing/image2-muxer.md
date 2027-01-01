# image2 muxer (numbered image sequences)

This is a scoped port of `libavformat/img2enc.c` (with the file name helpers of `utils.c`, the tag table of `img2.c` and the format guess of `format.c`) at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. A command such as

```
ffmpeg -f rawvideo -pixel_format yuv420p -s 640x360 -i /in.yuv /out/frame_%03d.bmp
```

writes `/out/frame_001.bmp`, `/out/frame_002.bmp`, ... with the same names and bytes as the pinned reference.

Notices: `packages/containers/NOTICE-IMAGE2` and `packages/avformat/NOTICE-IMAGE2`. Capability: `muxer.image2` (`partial`). The image2 *demuxer* is not part of this work (`demuxer.image2` stays `unimplemented`).

## Code

| File | Role |
|---|---|
| `packages/containers/src/image2.ts` | `ff_bprint_get_frame_filename` (`image2FrameFilename`), `av_filename_number_test`, `IMG_TAGS` / `ff_guess_image2_codec`, the image2 muxer extension list, `av_guess_format`'s image2 choice and `write_packet`'s file name for one image (`image2FileName`). Pure functions, no I/O. |
| `packages/avformat/src/image2-output.ts` | `prepareImage2Output` (selection, codec guess, muxer AVOptions, refusals; rewrites the output to the image2pipe form), `attachImage2Output` / `claimImage2Output` (the session a backend claims) and `openImage2Sequence` (overwrite check, then one file per packet). |
| `packages/avformat/src/raw-video.ts` | bmp, pbm, pgm, ppm, pgmyuv and pam images from declared rawvideo: the synchronized image2pipe packets go to the sequence instead of one file. |
| `packages/avformat/src/qoi-stream.ts` | qoi images from declared rawvideo, the same way. |
| `packages/avformat/src/index.ts` | Routing: image2 is recognized before any other dispatch, so every refusal precedes I/O. |
| `packages/cli/src/index.ts` | Accepts the six image2 muxer options (`-update`, `-start_number`, `-frame_pts`, `-strftime`, `-atomic_writing`, `-protocol_opts`). |

## Selection

- `-f image2`, or no `-f` and a file name `av_guess_format` maps to image2: a numbered pattern (`av_filename_number_test`) with an extension from `IMG_TAGS` (`x%d.pnm` qualifies, `x.pnm` does not), or an extension from the image2 muxer list (`one.bmp`, `one.qoi`) that no muxer earlier in `av_muxer_iterate` order also lists. Matching is ASCII case-insensitive on the text after the last dot. `avif` is the one exception: movenc.c's `ff_avif_muxer` lists it and precedes image2 in allformats.c, and `av_guess_format` keeps the first of equal scores, so a `.avif` name without `-f` (including `f%d.avif`, which `IMG_TAGS` does not know) selects the avif muxer. Native then fails (no bmp/qoi tag in avif: exit 234; no AV1 encoder for the default codec: exit 8); the port refuses it as the unimplemented avif muxer before any output. `-f image2` with a `.avif` name is an ordinary image2 output.
- The encoder is `-c:v`/`-vcodec` when given, else `ff_guess_image2_codec` of the name, else the muxer's `mjpeg` default. Implemented: `bmp`, `pam`, `pbm`, `pgm`, `pgmyuv`, `ppm` (also `.pnm`) and `qoi`.
- Timing is the image2pipe timing: image2 has `AVFMT_NOTIMESTAMPS` and no `AVFMT_VARIABLE_FPS`, so the default is CFR, exactly as for image2pipe. `-r`, `-fpsmax`, `-fps_mode`, `-frames:v`, `-t`, `-ss`, `-vf`, `-pix_fmt`, `-s` and `-aspect` behave as on the image2pipe path of the same backend.

## File names (`write_packet`)

- `%d`, `%Nd` and `%0Nd` print the number zero-padded to N characters (printf `"%0*" PRId64`; `%3d` pads with zeros too). A negative number gets one more column for its sign. `%%` is a literal `%`. Any other conversion (`%x`, a trailing `%`) makes the name invalid. Several `%d` are allowed in a name (`AV_FRAME_FILENAME_FLAGS_MULTIPLE`).
- The number is the image counter `img_number`, starting at `-start_number` (default 1, `[0, INT_MAX]`, parsed as an AVOption expression with half-even rounding: `1.5` and `2.5` are both 2, `0x10` is 16). It is a C `int`: after `INT_MAX` it wraps to `INT_MIN`, as native does.
- `-frame_pts 1` uses the packet pts in the stream (encoder) time base instead, starting at 0 (with `-r 10` the pts count in 1/10 s). A name without a pattern then fails before any file with exit 234.
- `-update 1` writes every image to the URL itself (the last image remains), with or without a pattern in it.
- A name without a valid pattern and without `-update` writes the first image under the URL itself, with native's two warnings as diagnostics. The second image fails with `Cannot write more than one file with the same name` (exit 234); the first file stays published, as native leaves it.
- Each image is opened, written in `maxBufferBytes` chunks, and committed before the next one opens: nothing beyond one encoded image is buffered, and `ExecResult.outputs` lists every published name once, in publication order. A failure after some images were written reports them as published outputs (exit status from the failure: 234 for naming errors, the filesystem's status for open errors).

## Overwrite rules

`fftools/ffmpeg_mux_init.c` never calls `assert_file_overwrite` for `AVFMT_NOFILE` muxers, except image2 with a name that fails `av_filename_number_test`. So:

- A numbered pattern is never checked: existing images are overwritten even with `-n`, and `-y -n` together is accepted.
- A name without a pattern is checked once, as one file: `-n` (or no `-y` without a terminal) with an existing file exits 0 without writing; `-y -n` fails with exit 234.
- Every image file is opened with `overwrite: true` (`io_open` with `AVIO_FLAG_WRITE` truncates).

Invalid muxer option values fail after the overwrite check and before any file, like `avformat_write_header`: booleans (`-update`, `-frame_pts`, `-strftime`, `-atomic_writing`) follow `set_string_bool`: `auto` (out of range), then `av_match_name` against `true,y,yes,enable,enabled,on` and `false,n,no,disable,disabled,off` literally (each entry compared over the longer of its length and the value's, so values spanning commas such as `y,yes` or `true,` match while `yes,no` does not), else a complete base-10 integer in `[0, 1]` (exit 234 otherwise, `auto` included); `-start_number` outside `[0, INT_MAX]` is exit 222, a malformed expression exit 234.

## Refused before any output

- Inputs other than declared rawvideo (`-f rawvideo`), `-filter_complex`, several inputs or outputs.
- `png` (the pinned reference build has no png encoder; native fails with exit 8), `mjpeg` (the default for unknown extensions and `.jpg`), `rawvideo` (including `split_planes` for `.y`), stream copy, and every other encoder.
- `-strftime 1`, `-atomic_writing 1` and any `-protocol_opts`.
- `%Nd` widths above 4096 (native tries to allocate the text and then fails to open the file).

## Evidence

- `tests/differential/image2-muxer.test.ts`: six source formats and sizes times 48 commands (codecs, patterns, start numbers including the `INT_MAX` wrap, `-frame_pts`, `-update`, rates, time selection, filters, the single-name failure and invalid option values): 816 files byte-identical with native names, 231 successful and 51 failing commands with native statuses. A second run with the default (non-scalar) pixel arithmetic: 144 files. Scoped refusals with native succeeding, png and over-wide patterns where native fails, `.avif` names without `-f` (native's avif muxer fails with exit 234 or 8, the port refuses without writing) and with `-f image2` (byte-identical), 32 comma-spanning boolean values for `-update` / `-frame_pts` (16 ok, 16 exit 234, matching native), and the overwrite rules with `-n`, `-y -n` and no flag.
- `tests/integration/image2-cli.test.ts`: the real Node launcher against native (five sequences, three refusals).
- `tests/workers/image2.test.ts`: Miniflare R2, every image a separate R2 object, byte-identical with native, no staging residue, bounded writes (39 files).
- `tests/unit/image2.test.ts`: a naive restatement of `ff_bprint_get_frame_filename` over fixed and 20000 generated patterns, `IMG_TAGS` and the muxer extension list parsed from the pinned sources, the image2 extensions an earlier muxer claims (allformats.c order and every `.p.extensions` of libavformat: only `avif`), a naive `av_match_name` restatement over 20000 generated values, option parsing, publication order and partial-failure outputs over an in-memory filesystem, cancellation.
