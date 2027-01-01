# image2 demuxer (numbered image sequences) and bmp_pipe

`demuxer.image2` ports the file-sequence half of `libavformat/img2dec.c` (`ff_image2_demuxer`): numbered
patterns such as `img%03d.bmp`, the `-f image2` single-file mode and the demuxer options that decide which
files are read and how they are timed. `demuxer.bmp_pipe` is the `bmp_pipe` image pipe (`bmp_probe` plus the
bmp parser framing of a concatenated BMP stream), which was already carried by the BMP image2pipe backend;
this item certifies it against Native on concatenated streams and fixes its probe score against image2.

Both are byte-exact with the pinned darwin-arm64 reference (`.build/reference/ffmpeg`, `ffprobe`) on the
scope below. Nothing falls back to a native binary.

## Code

- `packages/containers/src/image2-demux.ts`: `find_image_range`, the non-pipe `ff_img_read_header`
  (pattern type resolution, the PT_NONE fallback, ENOENT, time base, duration, codec guess) and
  `ff_img_read_packet` (one whole file per packet, read through the VFS one file at a time; loop wrap; empty
  file = EOF; `Could not open file`), plus `img_read_probe`'s scores.
- `packages/avformat/src/image2-input.ts`: the ffmpeg route. Demuxer AVOptions, decoders (bmp, ppm/pgm/pgmyuv/
  pbm/pam, mjpeg, qoi, and gif by `-c:v gif`), rawvideo/framecrc/framemd5 output, stream copy to framecrc/
  framemd5/rawvideo/image2pipe, the decoder error policy and the demux error ending.
- `packages/avformat/src/ffprobe/image2.ts`: `-show_streams` / `-show_format` of image2 sequences.
- Routing (`packages/avformat/src/index.ts`): `-f image2`, or no `-f` and a URL that `img_read_probe` claims
  before opening anything (a numbered pattern, or glob characters, with an image extension). A declared
  single JPEG file (`-f image2 -i x.jpg` without sequence options) stays on the JPEG route, which already
  ports that mode with filters and the mjpeg encoder. An opened `.bmp`-like file whose BMP reserved field is
  nonzero scores 12 in `bmp_probe` and loses to image2's extension score 50: it is decoded as one image2
  packet, like Native, instead of through the bmp parser.

## Behaviour reproduced

- Selection: `img_read_probe` returns 100 for a numbered pattern with an IMG_TAGS extension and 52 for glob
  characters, so `-i img%03d.bmp` needs no `-f`. GIF is not an IMG_TAG: `-f image2 -i g%d.gif` has no codec
  and Native fails (the gif demuxer wins the per-packet probe); `-c:v gif -f image2` works and is supported.
- `find_image_range`: the first index in `[start_number, start_number + start_number_range)`, then the
  doubling search (last+1, last+2, last+4, ...) that can jump over gaps; reading then stops at the first gap
  with `Could not open file` (status 0, or 254/243/236 for ENOENT/EACCES/ENOTDIR under `-xerror`).
- No match and no file under the literal URL: `Could find no file or sequence with path '...' and index in
  the range a-b`, status 254, nothing written. A literal file (no `%d`, or the fallback) is read as one image.
- `-pattern_type none|sequence|default|glob` (named constants or expressions; unknown values fail with
  EINVAL after all options are set). `glob` is accepted only for names without wildcard, bracket, brace or
  escape characters, which `glob(GLOB_NOCHECK|GLOB_NOMAGIC)` returns unchanged (one image).
- `-start_number` (INT_MIN..INT_MAX, expression, ERANGE 222), `-start_number_range` (1..INT_MAX),
  `-framerate` (AV_OPT_TYPE_VIDEO_RATE, default 25; time base 1/framerate), `-loop` (set_string_bool; the
  index wraps, pts keeps counting).
- Packets: whole files, key flagged, pts 0, 1, 2, ... duration 1; an empty file ends the input silently; the
  first image missing or empty: `Output file does not contain any stream` (234).
- Stream parameters from the first image that decodes (leading undecodable images are skipped like
  `avformat_find_stream_info` does); decode errors follow ffmpeg_dec.c (`-xerror` with the decoder's status,
  `-max_error_rate` float32 check, 69 when exceeded); rawvideo is VSCFR (a failed image is filled by
  duplication), framecrc/framemd5 VFR (a failed image leaves a pts gap).
- Stream copy writes the file bytes as packets; the framecrc/framemd5 header carries the decoded codec
  parameters (dimensions, sample aspect ratio).
- ffprobe: codec names/long names, `Baseline`/`Sequential` MJPEG profiles, pix_fmt, pgmyuv `tv` range, JPEG
  `pc`/`bt470bg`/`center`, QOI linear transfer, bits_per_raw_sample, r/avg_frame_rate, time_base,
  start_pts/start_time 0, duration_ts in images, format duration, size N/A, probe_score 100 (probed) or 25
  (`-f image2`), default and json writers, the ENOENT failure.
- bmp_pipe: 4096-byte reads through the bmp parser split a concatenated stream by each header's declared
  file size; `-f bmp_pipe` and probed `.bmp` inputs decode (framecrc, rawvideo) and copy (framecrc, image2pipe) like Native,
  including a reserved field set (declared bmp_pipe) and junk between pictures.

## Refused before any output

PNG (no png decoder in the reference build) and the other IMG_TAGS codecs EdgeFFmpeg does not decode
(tiff, webp, targa, ...); unknown extensions without `-c:v` (Native's per-packet format probe);
`-ts_from_file`, `-frame_size` (an image2pipe option), `-export_path_metadata`, `-pixel_format`,
`-video_size`; glob patterns with magic characters; `-loop 1` without an output `-frames:v` (Native runs
forever); filters, `-pix_fmt`, `-s`, `-r`, `-ss`/`-t`, maps other than the single video stream, encoders
other than rawvideo, muxers other than framecrc/framemd5/rawvideo (plus image2pipe for copy), image2pipe
copy of GIF (img2enc re-muxes GIF through the gif muxer); pictures that change size, pixel format or
sample aspect ratio mid-sequence; stream copy whose first image does not decode; truncated QOI rasters
(Native leaves the rest of its pooled frame buffer); JPEG EXIF orientation (pass `-noautorotate`); several
inputs. ffprobe refuses `-show_packets`, forced decoders (so GIF sequences) and invalid option values.

## Evidence

- `tests/differential/image2-demuxer.test.ts`: 19 Native-encoded sequences (BMP bgr24/pal8/bgra/rgb555/monob,
  PPM/PNM, PGM 8/16-bit, PGMYUV, PBM, PAM rgb24/rgba/rgb48, QOI rgb/rgba, JPEG 4:2:0/4:4:4, GIF) decoded to
  framemd5/framecrc/rawvideo at three rates (228 commands), stream copied (94 commands), 33 option/pattern
  commands, 22 demux/decode error commands, 16 refusals, 144 + 7 ffprobe commands, and 90 + 8 bmp_pipe
  commands (concatenated streams declared and probed, reserved field, junk).
- `tests/integration/image2-demuxer-cli.test.ts`: the real Node `ffmpeg` and `ffprobe` launchers against
  Native on the same directory (6 ffmpeg commands, 3 ffprobe commands, 3 refusals without files).
- `tests/unit/image2-demuxer.test.ts`: `find_image_range` against an independent restatement over 3000
  generated sequences, header/packet semantics, probe scores against a naive table, option statuses and
  pre-output refusals.

Workers/workerd and Linux references were not run for this item.
