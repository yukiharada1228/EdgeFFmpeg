# framestep video filter

`framestep` passes one frame in every `step` frames. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_framestep.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-FRAMESTEP`; the descriptor and converter are `packages/avfilter/src/video-ops/framestep.ts`. `-vf framestep=10,tile=3x3` builds a contact sheet with [tile](tile.md).

## Syntax

`framestep[=step]`: `step` is `AV_OPT_TYPE_INT` in `[1,INT_MAX]`, default 1 (`step=2.5` is 2 through `llrint`). Native statuses: 8 unknown option, 222 out of range, 234 malformed value and `No option name near`.

## Behaviour

- `filter_frame` forwards the frame unchanged (pts, duration, data) when the input link's `frame_count_out` before the frame is a multiple of `step` (frames 0, step, 2*step, ...), and frees it otherwise.
- `config_output_props` keeps the time base and sets the frame rate to `av_div_q(rate, step/1)` (an unknown 1/0 rate stays 1/0).
- The output EOF follows the input EOF at once with `guess_status_pts`.

## Paths and refusals

Role `rate` on the actor and timed paths (`chainOnly`, `refusesCommands`), every pixel format (metadata only). Refused: `enable=` (Native timeline support; `framestep timeline (enable) is not implemented`), expression values, quoting, option files, generic threads options, runtime commands.

## Evidence

See [tile.md](tile.md#evidence): the shared unit file checks the kept frames, durations and status against `frame_count_out % step` restated independently, and the shared differential file runs framestep alone and with tile, thumbnail, trim, setpts and fps on every scheduler and time profile, with framemd5 hashes and Native errors.
