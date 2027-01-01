# yuv4mpegpipe demuxer (YUV4MPEG2 / `.y4m` input)

This is the input side of `libavformat/yuv4mpegdec.c` at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, with the `demux.c`, ffmpeg CLI and ffprobe behaviour that follows from the stream it creates. Outputs are byte-identical to the pinned reference on the scoped subset below. The muxer is documented in [yuv4mpegpipe.md](yuv4mpegpipe.md).

Notices: `packages/containers/NOTICE-YUV4MPEG-DEMUX` and `packages/avformat/NOTICE-YUV4MPEG-DEMUX`. Capability: `demuxer.yuv4mpegpipe` (`partial`).

## Code

| File | Role |
|---|---|
| `packages/containers/src/yuv4mpeg-demux.ts` | Literal port of `yuv4_read_header` (`parseYuv4mpegHeader`), `yuv4_read_packet` (`readYuv4mpegPacket`, `scanYuv4mpegFrames`), `yuv4_read_seek` (`yuv4mpegSeekPosition`), `yuv4_probe` and the `y4m` extension score, `st->duration`, and the `av_image_check_size2`/`av_image_get_buffer_size` facts the header relies on. |
| `packages/avformat/src/yuv4mpeg-input.ts` | The ffmpeg route: opening (Native's header messages and exit statuses), the packet table, stream copy (written here), and decoding through the declared rawvideo backend. |
| `packages/avformat/src/raw-video-rate.ts` | `yuv4mpegStreamRates`: `avformat_find_stream_info`'s packet loop, `tb_unreliable`, `ff_rfps_add_frame`/`ff_rfps_calculate` and `av_guess_frame_rate` for this stream, giving `r_frame_rate` and the rate the decoder runs at. |
| `packages/avformat/src/raw-video.ts` | `RawVideoStreamFacts`, an optional argument of `executeRawVideo`: the exact stream rate (no `av_parse_video_rate` bound), the decoder rate, the stream sample aspect ratio, and opting in to the framemd5 muxer. Declared `-f rawvideo` input passes none of them and is unchanged. |
| `packages/avformat/src/video-output/yuv4mpeg-output.ts` | `Yuv4mpegRequest.input`: the field order, chroma location and colour range decoded frames carry, applied the way `enc_open` and `pick_format` apply them. |
| `packages/containers/src/raw-video.ts`, `actor-video/dynamic-video-mux.ts` | An optional `PacketListing` (hashenc.c framemd5) next to the framecrc listing. |
| `packages/avformat/src/ffprobe/yuv4mpeg.ts` | ffprobe stream and format sections. |
| `packages/avformat/src/index.ts`, `ffprobe/ffprobe.ts`, `ffprobe/options.ts` | Routing and `-f yuv4mpegpipe`. |

Routing: `-f yuv4mpegpipe` on the only input, or one undeclared input named `*.y4m` (case-insensitive) whose first bytes are `YUV4MPEG2` (`yuv4_probe` returns `AVPROBE_SCORE_MAX`). Undeclared inputs with other names are not content-probed here; use `-f yuv4mpegpipe` (as for `-i pipe:0`). A `.y4m` name without the magic, which Native opens with the extension score 1, continues to the other routes. ffprobe attributes the magic wherever it is probed, and `-f yuv4mpegpipe` gives `probe_score=0`.

## Demuxer

- The header line is read byte by byte up to `MAX_YUV4_HEADER` (128): no newline is `Header too large.` (also for an empty input), a wrong magic `Invalid magic number for yuv4mpeg.` (both `EINVAL`). Tags are scanned from the 11th byte: `W`/`H` with `strtol` narrowed to `int` (the end pointer stays put when nothing converts, and the scan then skips one byte), `C` against the table in its order (the first prefix match wins, so `C420p10x` is `yuv420p10le` and `Cmonox` is `gray`), `XYSCSS=` as the older fallback table, `I` (`?`, `p`, `t`, `b`; `m` is `ENOTSUP`, anything else `EINVAL`), `F`/`A` with `sscanf("%d:%d")`, `XCOLORRANGE=FULL|LIMITED`; unknown tags are skipped.
- Defaults and failures: missing `W` or `H` is `YUV4MPEG has invalid header.` and an unknown `C` is `YUV4MPEG stream contains an unknown pixel format.` (both `INVALIDDATA`). No colour space is `yuv420p` with an unspecified chroma location. A non-positive rate is 25/1, reduced with `av_reduce`. `A0:0` is 0:1; other values are kept as written (`A2:4`, `A-4:3`, `A3:0`). A picture size `av_image_check_size2` rejects logs `Picture size %ux%u is invalid` from `IMGUTILS` and fails with `AVERROR(EBUSY)` (the unsigned `packet_size` plus 6 read back as `int`).
- ffmpeg prints Native's demuxer line and `Error opening input: <av_err2str>` with exit status 183 (`INVALIDDATA`), 234 (`EINVAL`), 211 on Darwin or 161 on Linux (`ENOTSUP`), and 240 (`EBUSY`).
- `packet_size` is the picture size plus 6, `st->duration` is `(file size - data_offset) / packet_size`, the time base is the inverse reduced rate and `avg_frame_rate` the rate.
- Packets: a `FRAME` line of at most 80 bytes up to its newline (parameters skipped), then `packet_size - 6` payload bytes. Reaching the end first (inside the line or the payload) ends demuxing quietly and drops the partial packet; 80 bytes without a newline (even when they end the input) or a line not starting with `FRAME` is `INVALIDDATA`: ffmpeg logs `Error during demuxing: Invalid data found when processing input` and ends the input with exit 0. `pts` is `(position - data_offset) / packet_size`, duration 1, every packet a keyframe.
- `yuv4_read_seek` under the ffmpeg input `-ss`: `avformat_seek_file` passes `AVSEEK_FLAG_BACKWARD`, the time is rescaled to the stream time base with `av_rescale` (round to nearest), and the demuxer steps one packet back. Decoding trims to the start as for any input. Stream copy keeps the earlier packet (`copy_prior_start`), every packet shifted by the rescaled `-ss` (`ts_offset`), so it starts at `-1`. A seek past the end gives no packet. Native reads a pipe forward for the seek, so `-f yuv4mpegpipe -i pipe:0` behaves like a file.

## find_stream_info rates

`tb_unreliable` decides from the stream time base (no codec frame rate): rates from 5 to below 101 fps keep `r_frame_rate` at the header rate. Other rates run `ff_rfps_calculate` over the packets `avformat_find_stream_info` reads: while `duration_count` is below 40 (20 from 2000 fps), `read_size` below 5000000, and from the third packet `max(codec_info_duration, nb_frames / avg_frame_rate)` below 5 s; `codec_info_duration` counts packets from the third on. The standard rate with the smallest error below 0.01 is taken unless it raises the rate by 1% or more (`F30001:30000` gives `r_frame_rate=1/1`, `F99:1` keeps 99/1), otherwise the time base. `av_guess_frame_rate` gives the decoder rate (the header rate only against `r_frame_rate` above 210 fps with a header rate below 70). This replaces the declared rawvideo path's rate probe, which starts from packets without durations above 1000 fps and without `avg_frame_rate`.

## ffmpeg outputs

Scoped pixel formats (those with a frame pipeline here): `yuv420p` (`C420jpeg`, `C420mpeg2`, `C420paldv`, `C420`, or none), `yuv422p`, `yuv444p`, `gray` (`Cmono`), at any size. The other formats the header selects (`yuv411p`, `yuva444p`, `gray9`-`gray16`, `yuv4xxp9`-`16`) are refused before any output.

- **Stream copy** (`-c copy`, `-c:v copy`) to `framemd5`, `framecrc`, `rawvideo` and `yuv4mpegpipe`, with input `-ss`, `-frames:v`, `-map 0`/`0:v`, `-bitexact`. The listing time base is the stream's, the `#sar` line is the stream SAR when its numerator is nonzero (`streamcopy_init`, unreduced, any sign) and `0/1` otherwise. The yuv4mpegpipe header is `yuv4_write_header` over the copied codec parameters: field order, chroma location, colour range and that SAR (`A-4:3`, `A3:0` as written).
- **Decoding** to `rawvideo`, `framecrc`, `framemd5` and `yuv4mpegpipe` (`wrapped_avframe` or `rawvideo`): the packet payloads form a virtual declared rawvideo input, so `-pix_fmt`, `-vf`, `-s`, `-r`, `-fpsmax`, `-fps_mode`, `-frames:v`, `-t`, input and output `-ss`, `-aspect`, `-flags`, `-chroma_sample_location` and `-bitexact` behave as on that path, with the stream rate, the find_stream_info decoder rate and the stream SAR (kept unreduced; the encoder's SAR check drops invalid ones, e.g. negative or 300:1 at 6x4). framemd5 is hashenc.c's listing over the framecrc rows.
- The yuv4mpegpipe header of decoded input takes what `rawdec.c` frames carry once a frame configures the graph: `It`/`Ib` from `TT`/`BB` input (`enc_open` picks `TB` for top-field-first, so `-flags +ildct` keeps `It`), the chroma location unless `-chroma_sample_location` is set, the input colour range on YUV outputs (unspecified after gray input), a specified gray range on gray output and JPEG otherwise. Without a configuring frame (input `-ss` past the end, header-only input) none of these apply; the SAR does.
- Round trip: files written by the yuv4mpegpipe muxer port decode back to the same rawvideo, and copy or decode back to the same bytes.

## Evidence

`tests/differential/yuv4mpeg-demuxer.test.ts` compares against the pinned darwin-arm64 reference (`.build/reference/ffmpeg` with `-cpuflags 0` against the scalar profile, and `.build/reference/ffprobe`) byte for byte. A Native failure must fail with the same status and message and nothing opened; a scoped refusal is an `unsupported-command` before any output while Native succeeds.

| Suite | Cases |
|---|---|
| 20 Native-written files (the chroma sitings, `It`/`Ib` from `setfield` and `-flags +ildct`, `-aspect`/`setsar`, `XCOLORRANGE` limited and full for YUV and gray, 30000/1001, 1/3 and 120 fps, 1x1 and odd sizes) × 32 decode and copy variants × 5 input time options (none, `-ss 0.08`, `-ss 0.13`, `-ss 10`, `-t 0.1`), read through the `.y4m` probe | 2985 accepted, 215 scoped |
| Pipe input (`-f yuv4mpegpipe -i pipe:0`) with forward seeks | 168 |
| Input seeks: 4 rates × 19 `-ss` values × copy/decode outputs | 380 |
| Header rates beyond `av_parse_video_rate` and the rate search (26 rates incl. `2147483647:1`, `30001:30000`, `65537:65536`, `0:0`, `-7:1`, 45 and 3 frames) × 8 outputs | 416 |
| 44 hand-written headers (every tag form, defaults, junk tokens, and the failures) × 5 outputs × probe/`-f` | 300 accepted, 130 Native failures |
| Packet reading: FRAME parameters, truncation, invalid and over-long FRAME lines, header-only and trailing data × `-ss` × 4 outputs | 76 accepted, 12 scoped |
| Pixel formats without a pipeline and unported outputs/options | 9 scoped refusals |
| Round trip with the muxer port | 20 |
| ffprobe `-show_streams -show_format` (default, json, compact json with `-select_streams v`, `-f yuv4mpegpipe`) over the corpus, the headers and rate files, stdout, stderr and status | 328 compared, 8 scoped refusals |

`tests/unit/yuv4mpeg-demuxer.test.ts` restates both colour space tables by reading `yuv4mpegdec.c` itself, compares the header parser with a naive token restatement over 6600 headers, restates the packet loop over 300 generated streams, checks every header failure, the buffer sizes against `pixelLayout`, the probe, `yuv4_read_seek`, the rates Native reports, the route's refusals, statuses, budgets and cancellation, and the input properties in the yuv4mpegpipe header. `tests/integration/yuv4mpeg-demuxer-cli.test.ts` runs the Node ffmpeg and ffprobe launchers (`tools/cli/run.mjs`, `tools/cli/ffprobe.mjs`) against Native.

## Scoped refusals and gaps

- Decoding with a nonzero stream SAR together with `-vf` or `-s` (the filters' SAR arithmetic is not modelled on this path); `-aspect` overrides the SAR and is accepted.
- A full range (`XCOLORRANGE=FULL`) YUV input with `-vf` or converted to a non-YUV pixel format (conversions to YUV are range-independent and accepted).
- A `C420mpeg2`/`C420paldv` input filtered or resized to yuv4mpegpipe (the scaler resets the location the header would print).
- FRAME parameters long enough to shift `pts` (they add up to a packet), and input `-ss` with any FRAME parameters (Native's seek then lands inside a packet).
- Stream copy with `-t`/`-to`, filters, or other options; decoding to other muxers or encoders (AVI, Matroska, image2, GIF, BMP, MJPEG, PNG); `-filter_complex`; more than one input or output; `-xerror` on an input that ends with invalid data.
- Undeclared inputs that are not named `.y4m`, and `.y4m` names without the magic (Native's extension score 1); in ffprobe the latter are refused like other unattributed inputs.
- ffprobe `-show_packets`.
- Workers (workerd) runs are not part of this change.
