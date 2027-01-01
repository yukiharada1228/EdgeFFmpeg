# thumbnail video filter

`thumbnail` passes on the most representative frame of each batch of `n` consecutive frames (the frame whose colour histogram is closest to the batch average). It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_thumbnail.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-THUMBNAIL`; the descriptor is `packages/avfilter/src/video-ops/thumbnail.ts`, the converter `packages/avfilter/src/video-thumbnail.ts`. Contact sheets combine it with [tile](tile.md).

## Syntax

`thumbnail[=n:log]`, or named options. `n` is `AV_OPT_TYPE_INT` in `[2,INT_MAX]` (default 100), `log` `AV_OPT_TYPE_INT` with the `quiet`, `info` and `verbose` constants (default `info`). Native statuses as for [tile](tile.md): 8, 222, 234 and `No option name near`.

## Behaviour

- `filter_frame` caches each frame with three 256-bin histograms: packed RGB layouts count their three colour bytes (ARGB/ABGR skip the leading alpha), planar layouts count each non-alpha plane (`get_hist8`). The integer sums do not depend on the slice count.
- When `n` frames are cached, `get_best_frame` computes the binary64 per-bin average (summed in frame order, divided by the count) and picks the first frame with the smallest binary64 sum of squared differences; the others are freed and the chosen frame passes unchanged (pts, duration, data).
- At EOF `request_frame` passes the best frame of a partial batch and returns EOF, so the output status follows at once; a non-EOF input status drops the partial batch. The status timestamp is `guess_status_pts`.
- The output link keeps the input clock.

## Formats

`formats()` is Native `query_formats`: `packed_rgb_fmts` followed by the pixdesc walk (one colour component or planar, not float or bitstream, native-endian, separate chroma planes, at most 16 bits). Frames run in the eight-bit layouts with storage here (rgb24, bgr24, rgba, bgra, argb, abgr, gray, yuv420p, yuv422p, yuv444p, yuva420p, gbrp and the yuvj storage forms); others are refused at plan time (`thumbnail in pixel format gray16le is not implemented`). Sources outside the list (nv12, nv21) negotiate as Native does.

## Paths and refusals

Role `rate` on the actor and timed paths (`chainOnly`, `refusesCommands`). Up to `n` frames are held against the state budget (`thumbnail buffering N frames exceeds the B-byte state budget`, `resource-budget`). Refused: `enable=` (Native timeline support; `thumbnail timeline (enable) is not implemented`), `n` above 65536 (Native's `av_calloc` of `n` 3080-byte entries is host-dependent), expression values, quoting, option files, generic threads options, runtime commands. The selection message Native logs at the `log` level is not reproduced.

## Evidence

See [tile.md](tile.md#evidence): the shared unit file restates the histogram and selection independently on eight layouts (72 runs, ties to the first frame), and the shared differential file runs thumbnail alone and in sheets on every scheduler, in 13 formats, with framemd5 hashes and Native errors.
