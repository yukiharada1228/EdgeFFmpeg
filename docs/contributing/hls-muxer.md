# HLS muxer with MPEG-TS segments

`ffmpeg -i in.mp4 -c copy -f hls out.m3u8` (or an `.m3u8` output without `-f`) writes a media playlist and its MPEG-TS segments through the VFS as one output group. The muxer is adapted from pinned FFmpeg 9.0.2 `libavformat/hlsenc.c`, `hlsplaylist.c`, `mpegtsenc.c` and the ADTS header of `adtsenc.c`, with the auto-inserted `h264_mp4toannexb` filter (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avformat/NOTICE-HLS` and `packages/avcodec/NOTICE-H264-MP4TOANNEXB`.

| File | Role |
|---|---|
| `packages/avformat/src/hls-copy.ts` | CLI preflight, MP4 input, fftools streamcopy timestamps, mux interleaving, output group |
| `packages/avformat/src/hls-mux.ts` | Segment cutting, segment list, playlist text (`hls_write_packet`, `hls_append_segment`, `hls_window`) |
| `packages/avformat/src/hls-mpegts-mux.ts` | Per-segment MPEG-TS muxer state machine used by the segmenter (PAT/PMT/SDT, PES, PCR, ADTS); separate from the standalone `-f mpegts` muxer in `mpegts-mux.ts` |
| `packages/avcodec/src/bsf/h264-mp4toannexb.ts` | `h264_mp4toannexb` (shared with the raw h264 and mpegts muxers) |

The HLS route is taken before any other dispatch whenever the output is HLS or any HLS muxer option other than `-start_number` (also an image2 option) appears, so every refusal happens before the input is opened.

## Supported options

| Option | Native type | Notes |
|---|---|---|
| `-hls_time` | duration, default 2 s | `av_parse_time` syntax; negative values fail with Native's range message and status 222 |
| `-hls_init_time` | duration, default 0 | used only while `hls_list_size > 0` (Native semantics, including VOD keeping it for every segment) |
| `-hls_list_size` | int, default 5 | `0` keeps every segment; VOD/EVENT force 0 after the first segment |
| `-hls_playlist_type` | int: `vod`, `event`, `0`-`2` | VOD writes the playlist once at the end; the published playlist is always the final one |
| `-hls_segment_filename` | string | absolute VFS path; `%d`, `%0Nd` and `%Nd` expand the sequence number, `%%` is copied literally (as `replace_int_data_in_filename` does). Without a `d` field Native's "Invalid segment filename template" error (234) is returned |
| `-start_number` | int64 | first sequence number and `EXT-X-MEDIA-SEQUENCE` floor; the value passes through a double (`9223372036854775806` is stored as `INT64_MAX`) and the sequence wraps in two's complement as in the reference build |
| `-hls_flags` | flags | `independent_segments`, `omit_endlist`, `split_by_time`, `round_durations`, `discont_start` by name or value, with `+`/`-` tokens; a repeated `-hls_flags` replaces the previous value unless it starts with `+`/`-` (then it is appended, as `opt_default` does); bits above `iframes_only` are ignored |
| `-hls_allow_cache` | int | `0`/`1` write `EXT-X-ALLOW-CACHE`, other values write nothing |
| `-hls_segment_type` | int: `mpegts`/`0` | `fmp4` is refused |

The int, int64 and flags options are parsed like `opt.c` `set_string_number`/`write_number`: a constant of the option's unit, otherwise an `av_expr` expression with `default`, `max`, `min`, `none` and `all`; the range check is on the unrounded double and the value is stored with `llrint` (so `-hls_list_size 1.5` is 2 and `-hls_playlist_type 3` is Native's 222 range error, while `bogus` is the 234 parse error). The options are applied in `av_dict_set` dictionary order and the first error wins, as `av_opt_set_dict` does.

`-map`, `-vn`, `-an`, `-sn`, `-dn`, `-c[:spec] copy`, `-vcodec/-acodec copy`, `-y`, `-n`, `-hide_banner`, `-bitexact` are accepted. The HLS muxer is `AVFMT_NOFILE`, so fftools never runs `assert_file_overwrite`: existing files are replaced with or without `-y`, and `-y -n` together is not an error. Every open passes `overwrite: true`.

## Timestamps

Packets are read in the MOV demuxer order (`mov_find_next_sample` emulation of the MP4 reader), shifted by `-ic->start_time`, and then follow fftools and libavformat literally:

1. `of_streamcopy`: leading non-keyframes are dropped per stream; audio `pts` is replaced by `dts`.
2. `mux_fixup_ts`: video uses `av_packet_rescale_ts` to 1/90000; AAC uses `av_rescale_delta` through `1/sample_rate` with the 1024-sample frame; the DTS>PTS guess and the strict monotonic `last_mux_dts + 1` fix.
3. `guess_pkt_duration` (AAC fallback to the frame duration; zero-duration video packets are refused).
4. `ff_interleave_packet_per_dts` with `interleave_compare_dts` (equal dts: lower stream index first) and the 10 s `max_interleave_delta`; one stream passes through.
5. `handle_avoid_negative_ts` (make non-negative) from the first packet and the queue.

## Segmenting

`hls_write_packet` is ported as is: the threshold is `recording_time * number` (or `init_time * nb_entries + (sequence - start - nb_entries) * time` once the window dropped an entry), cuts only on reference-video keyframes (any packet for audio-only, any video packet with `split_by_time`), and durations are doubles computed as `(double)ticks * num / den`. The last segment is the accumulated reference durations plus one reference packet duration (`vs->duration + vs->dpp`). When the reference video stream never carries a packet, `vs->end_pts` stays `AV_NOPTS_VALUE`: the reference build folds `pts - end_pts > 0` into `pts > end_pts` while the duration subtraction wraps, giving Native's huge negative first `EXTINF` and `TARGETDURATION:0`; both are reproduced. `EXTINF` uses `printf("%f")` on the exact binary value with halves to even; `TARGETDURATION` uses `lrint`.

## MPEG-TS

One service (`Service01`, provider `FFmpeg`), PMT PID `0x1000`, elementary PIDs from `0x100`, VBR, `max_delay` 0.7 s (pts/dts + 1.4 s, PCR from `dts - 0.7 s`). The HLS muxer sets `sdt_period`/`pat_period` to `(INT_MAX/2)-1` seconds and `resend_headers` before every segment, so each segment starts with SDT, PAT, PMT; PAT/PMT are also re-emitted at a video keyframe following a non-key payload. The video PCR period is 1 (the inner stream has no `avg_frame_rate`); an audio-only PCR stream uses the "frame size not set" 512-sample fallback. H.264 packets get an AUD and, on IDR without in-band SPS, the Annex B extradata; AAC frames get the ADTS header and are buffered into PES packets up to 2930 bytes or `max_delay/2`. Audio language metadata (from MP4 `mdhd`, including `und`) writes the ISO 639 descriptor.

## Refused forms

Refused before any output is opened, with an explicit message: fMP4 segments, `-hls_key_info_file`/`-hls_enc` and the other encryption options, `-master_pl_name`, `-var_stream_map`, `-cc_stream_map`, `%v` names, HTTP/protocol outputs and HTTP options, `-hls_subtitle_path`/WebVTT, the flags `single_file`, `temp_file`, `delete_segments`, `append_list`, `program_date_time`, `second_level_*`, `periodic_rekey`, `iframes_only` (by name or value), relative segment paths, non-MP4 inputs, encoding (`-c` other than `copy`), video other than H.264 (e.g. MPEG-4 Part 2), audio other than AAC-LC (MP3/MPEG audio in MP4 needs the MPEG audio parser Native runs; explicit SBR/PS, implicit SBR, PCE configurations), and MP4 inputs whose `udta`/`meta`/`ilst` boxes carry a title, custom (`----`) or `keys` metadata, in `moov` or at the root before or after it (mov.c reads root boxes past `moov`; Native uses the title as the MPEG-TS service name).

Native header-time errors are matched with status and message: unset audio sample rate (234), ADTS-incompatible AudioSpecificConfig (183), no selected stream (234), unmatched `-map` (234), option range and flag validity (222) and parse (234) errors for every numeric option, in dictionary order.

## Evidence

Tests compare with the reference binary at test time (macOS arm64, pinned reference):

- `tests/differential/hls-mux.test.ts`: 156 fixture jobs (H.264 GOP/B-frames, AAC mono/stereo/language, audio-only, every supported option) plus 72 H.264 corpus jobs, byte-exact `.m3u8` and `.ts`; error parity (AVOption expressions, ranges, flags and dictionary order); overwrite semantics; title refusals in `moov` and at the root; the int64 sequence wrap near `INT64_MAX`; MP3 refusal.
- `tests/differential/hls-mux-corpus.test.ts`: all 2596 MP4 behaviour corpus inputs with two option sets (2030/2039 byte-exact, 453/444 Native failures matched by status, 113 MPEG-4 Part 2 refusals).
- `tests/integration/hls-mux-cli.test.ts` (Node launcher) and `tests/workers/hls-mux.test.ts` (Miniflare R2, including a write failure that publishes nothing).
- `tests/unit/hls-mux.test.ts`: naive restatements of the CRC, `%f`, templates, ADTS, `h264_mp4toannexb`, segment cutting, playlist text, packet planning and the refusal matrix.

Fixtures are `compat/behavior-specs/hls-mux/inputs.json`, regenerated by `node tools/differential-runner/hls-mux/generate.mjs`.
