# DASH muxer (static VOD, fragmented MP4 segments)

`ffmpeg -i in.mp4 -c copy -f dash out.mpd` (or an `.mpd` output without `-f`) writes a static MPD manifest, one init
segment per stream and its fragmented MP4 media segments through the VFS as one output group. The muxer is adapted from
pinned FFmpeg 9.0.2 `libavformat/dashenc.c`, `dash.c`, `codecstring.c` and the `movenc.c` configuration dashenc.c opens
per stream (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avformat/NOTICE-DASH` and
`packages/containers/NOTICE-DASH`.

```ts
await ffmpeg.exec(['-i', '/in.mp4', '-c', 'copy', '-f', 'dash', '/out/out.mpd']);
await ffmpeg.exec(['-i', '/in.mp4', '-c', 'copy', '-seg_duration', '2', '-use_timeline', '0', '/out/out.mpd']);
await ffmpeg.exec(['-i', '/in.mp4', '-c', 'copy', '-seg_duration', '4', '-single_file', '1', '/out/out.mpd']);
```

| File | Role |
|---|---|
| `packages/avformat/src/dash-copy.ts` | CLI preflight and AVOption parsing, MP4 input, per-representation copy plans, stream descriptions (`ff_make_codec_str`, frame rate, field order, aspect ratio), mux.c interleaving, output group |
| `packages/avformat/src/dash-mux.ts` | `dash_write_packet`/`dash_flush`/`dash_write_trailer` segmenting, `add_segment`, `ff_dash_fill_tmpl_params`, the final `write_manifest` |
| `packages/containers/src/mp4/dash-fragment.ts` | The movenc.c context of one representation (`+dash+delay_moov+skip_trailer+frag_custom`): the delayed ftyp/moov init segment, sidx + moof + mdat per segment, `styp` |
| `packages/containers/src/mp4/mov-variant.ts` | The fragment moov, with `mov_write_edts_tag` when `use_editlist` is 1 |

The dash route is taken before HLS (the two share `-method`, `-http_user_agent` and `-http_persistent`) whenever the
output is dash or any dash-only muxer option appears, so every option error and refusal happens before the input is
opened.

## Supported options

| Option | Native type | Notes |
|---|---|---|
| `-seg_duration` | duration, default 5 s, `[0, INT_MAX]` µs | `av_parse_time` syntax; out-of-range values fail with `Value ... out of range [0 - 2147.48]` (222), unparsable ones with status 234 |
| `-use_template`, `-use_timeline` | bool, default 1 | `SegmentTemplate` with a `SegmentTimeline`, a duration template, or a `SegmentList` |
| `-single_file`, `-single_file_name` | bool / string | one file per representation (`<basename>-stream<i>.mp4` or the template), `BaseURL` + byte ranges, `indexRange` of each segment's sidx; disables templates |
| `-init_seg_name`, `-media_seg_name` | string | `$RepresentationID$`, `$Number[%0Nd]$`, `$Bandwidth[%0Nd]$`, `$Time[%0Nd]$`, `$$`, and `$ext$` (case-insensitive) as `ff_dash_fill_tmpl_params`/`av_strireplace`; names are relative to the manifest directory |
| `-window_size` | int, only 0 | any other value is a live sliding window (refused) |
| `-extra_window_size` | int | parsed and range-checked; it only matters with a window |
| `-dash_segment_type` | `auto`, `mp4` | `webm` is refused |
| `-mpd_profile` | flags, `dash` | `0`/`none` is Native's "At least one profile must be enabled." (234); `dvb_dash` is refused |
| `-frag_type`, `-frag_duration` | `none`, 0 | other values are refused |
| `-streaming`, `-ldash`, `-lhls`, `-remove_at_exit`, `-global_sidx`, `-hls_playlist`, `-index_correction`, `-ignore_io_errors`, `-http_persistent`, `-write_prft` | bool | accepted at their defaults, refused otherwise |

Booleans follow `set_string_bool` (`true`/`yes`/`on`/..., a whole `strtol` saturating at the 64-bit `LONG_MAX`/`LONG_MIN`
and then truncated to `int`, so `4294967297` is 1 and `-write_prft 99999999999999999999` is -1; `auto` = -1), the integer and flags options
`set_string_number`/`write_number`, and the options are applied in `av_dict_set` dictionary order with the first error
winning, as `av_opt_set_dict` does. `-map`, `-vn`, `-an`, `-sn`, `-dn`, `-c[:spec] copy`, `-vcodec/-acodec copy`,
`-bitexact`/`-fflags +bitexact` (passed to every segment muxer: no `Lavf` encoder tag), `-y`, `-n` and `-hide_banner`
are accepted; a source track mapped more than once feeds each of its output streams (one representation each). The dash muxer is `AVFMT_NOFILE`, so fftools never runs `assert_file_overwrite`: existing files are
replaced with or without `-y`.

## Packets and segments

The copy plan of each representation uses the clock its movenc.c chooses (the source clock, a video clock below 10000
doubled until it reaches 10000, the sample rate for AAC); the packets follow fftools streamcopy and mux.c exactly as on
the MP4 copy path. The dash context's own interleaver (`ff_interleave_packet_per_dts`, exact `av_compare_ts`, ties by
stream index, the 10 s `max_interleave_delta`, the trailer flush) decides the order `dash_write_packet` sees.
`avoid_negative_ts` is disabled (the segment muxers keep edit lists), so negative dts reach the segments unchanged.

`dash_write_packet` is ported as is: a zero duration is filled from the dts difference; a segment is cut at a keyframe
once `pts - start_pts` (with a template and no timeline: `pts - first_pts` against `segment_index * seg_duration`)
reaches `seg_duration`; a video cut also flushes the audio streams whose segment index is not ahead; `start_pts` of a new
segment is the previous `max_pts`; `add_segment` trims a negative start (cut by the edit list). The trailer takes
`mediaPresentationDuration` from stream 0 and, without any cut, `minBufferTime` from stream 0's last segment.

## Segment files

Per representation, movenc.c runs with `dash`, `delay_moov`, `skip_trailer` and `frag_custom`:

- **Init segment** (written after the first packet): `ftyp` `iso5` (minor 0x200; `iso5`, `iso6`, `mp41`) and an empty
  moov (mvhd duration 0 and next_track_ID 2, zero tkhd/mdhd durations, empty sample tables, `mvex`/`trex`) with an edit
  list: `use_editlist` is 1 under `delay_moov`, so `mov_write_edts_tag` writes one entry with media time `-start_dts`
  (or a delay entry when the first pts is positive) and the fragmented duration 0. The inner stream has no metadata:
  language `und`, default handler names, no compressor name.
- **Media segment**: `styp` (`msdh`, `msdh`, `msix`), one `sidx` (version 1, one reference, earliest presentation time
  clamped at 0), `moof` (`mfhd` from 1, `tfhd` default-base-is-moof with default duration/size/flags, `tfdt`, `trun`)
  and `mdat`. The first sample of every fragment after the first takes the dts implied by the previous durations and
  the pts that keeps its cts at `end_pts - dts`, as `ff_mov_write_packet` does for dash with sidx.
- With `single_file` the init segment and every fragment (without `styp`) go to one file.

## Manifest

The final `write_manifest` is reproduced byte for byte: the `isoff-live` profile, `type="static"`,
`mediaPresentationDuration`, `maxSegmentDuration` (`seg_duration`), `minBufferTime` (twice the last segment duration),
the empty `ProgramInformation` and `ServiceDescription`, one `AdaptationSet` per stream (`frameRate` from the stream's
`avg_frame_rate`, `maxWidth`/`maxHeight`, `par` from `av_reduce(width * sar.num, height * sar.den, 1 << 20)`, `lang` from
the language metadata) and its `Representation`: `codecs` from `ff_make_codec_str` (`avc1.PPCCLL` from the avcC,
`mp4v.20`, `mp4a.40.<aot>`), `bandwidth` from the codec bit rate stored in an `int` (or, when it is 0, the
representation's bytes over the presentation duration), `scanType="unknown"` when probing leaves the field order unknown
(MPEG-4 Part 2), `sar`, `audioSamplingRate` and `AudioChannelConfiguration`, then the segment template, timeline (with
`t`/`d`/`r` compaction) or segment list. Only the final static manifest is published; the dynamic manifests Native
rewrites while segments are produced are not reproduced.

## Refused forms

Refused before any output is opened, with an explicit message: `-streaming 1`, `-ldash 1`, `-lhls 1`,
`-remove_at_exit 1`, `-window_size` above 0, `-dash_segment_type webm`, `-hls_playlist 1`, `-hls_master_name`,
`-master_m3u8_publish_rate`, `-utc_timing_url`, `-method`, `-http_user_agent`, `-http_opts`, `-http_persistent 1`,
`-timeout`, HTTP/protocol manifest URLs, `-format_options`, `-adaptation_sets`, `-frag_type` other than none,
`-frag_duration`, `-global_sidx 1`, `-index_correction 1`, `-write_prft 0/1`, `-mpd_profile dvb_dash`,
`-target_latency`, `-min_playback_rate`/`-max_playback_rate`, `-update_period`, `-availability_start_time_ms`,
`-suggested_presentation_delay`, segment names with directories, name templates whose files collide, encoding (`-c`
other than `copy`), non-MP4 inputs, subtitles, codecs other than H.264/MPEG-4 Part 2/AAC, H.264 that may be field coded
(`frame_mbs_only_flag` 0) or carries a non-square VUI aspect ratio without `pasp`, zero-duration packets, and the source
properties the MOV-family copy planner refuses (a title or other iTunes metadata, display matrices, differing track and
sample entry sizes, ...).

Native errors are matched with status and message: option range (222) and parse (234) errors for every option in
dictionary order, `At least one profile must be enabled.` (234), audio-only output with `-seg_duration 0` (234;
Native also leaves an empty init segment, EdgeFFmpeg opens nothing), no selected stream (234), unmatched `-map` (234).

## Evidence

Tests compare with the reference binary at test time (macOS arm64, pinned reference sha256 `1b86106f…`), the `.mpd`
text and every init/media segment byte for byte:

- `tests/differential/dash-mux.test.ts`: 86 fixture jobs on the stored HLS H.264/AAC fixtures (GOP 2, B-frames, mono and
  stereo AAC with a language, audio only, encoder tag) with every option shape; 80 jobs on stream copies of Native
  `mpeg4`/`aac` encoder outputs (B-frames, three streams with languages, 12 s of audio against 1 s of video, 30000/1001
  rates, a 600 Hz video clock, audio as stream 0, two audio streams without video, a non-bitexact input); 555 jobs on the 85 MP4 demux behaviour inputs and the 26 H.264 MP4
  corpus inputs with five option sets; five jobs mapping one source track more than once; boolean values past 32 bits;
  option and header-time error parity; the refusal matrix; overwrite semantics.
- `tests/integration/dash-mux-cli.test.ts` (Node launcher and its real filesystem) and `tests/workers/dash-mux.test.ts`
  (Miniflare R2, including a write failure that publishes nothing).
- `tests/unit/dash-mux.test.ts`: naive restatements of the name templates, `write_time`, `av_strireplace` and
  `xmlescape`; the init segment's ftyp/mvhd/tkhd/elst and a fragment's sidx/mfhd/tfhd/tfdt/trun (with the dash first-pts
  rewrite) parsed box by box; segment cutting with audio self-cuts and timeline compaction; `single_file` byte ranges and
  duration templates; the interleaver's 10 s delta; option parsing and routing.

Not covered: Linux reference evidence, the encoder routes, files above 4 GiB, production Cloudflare runs.
