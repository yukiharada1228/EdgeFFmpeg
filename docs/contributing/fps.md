# fps

`fps` converts video to a constant frame rate by dropping or repeating frames,
as in `-vf fps=10`, `-vf fps=ntsc` or `-vf fps=fps=12:round=up` (Native
`libavfilter/vf_fps.c`). The descriptor is
`packages/avfilter/src/video-ops/fps.ts`. The converter is in
`packages/avfilter/src/frame-rate.ts`, and `av_rescale_rnd` with every rounding
method is in `packages/avutil/src/mathematics.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-FPS`.

`fps` is the first video operator with the role `rate` (see
[Video filter registry](video-filter-registry.md#roles)). Rate operators are
flagged for the `actor` and `timed` paths only and must set `chainOnly` and
`refusesCommands`. They provide two descriptor members:

- `rateClock(step, inputClock, instance)`: the output link clock that
  `config_props` configures. The timed planner (`activation/plan.ts`) and the
  actor clock loop (`activation/actors.ts`) call it next to the `join` and
  `stripsFrameRate` branches, so every node after `fps`, the sink and the
  output stages see the new time base and frame rate.
- `rateConverter(step, inputClock, options)`: one converter per actor node and
  per opened timed-executor stream. It returns `outputClock`, `stateBytes`,
  `retainedFrames`, `push(frame, pts)`, `end(statusPts)` and `dispose()`.

Nothing is special-cased by the name `fps`.

## Syntax

Options follow Native's `fps_options` and `ff_filter_opt_parse`:

| Option | Value | Default |
|---|---|---|
| `fps` | string, evaluated in `config_props` | `25` |
| `start_time` | double | `DBL_MAX` (unset) |
| `round` | `zero`, `inf`, `down`, `up`, `near` or 0 to 5 | `near` |
| `eof_action` | `round`, `pass` or 0 to 1 | `round` |

- Positional values follow the shorthand order
  `fps:start_time:round:eof_action` until the first `key=value`. A later value
  wins. Whitespace around keys and values and a trailing `:` are accepted (the
  scanner `trim`, `atrim`, `pad` and `fade` use).
- `round` and `eof_action` follow `set_string_number`: the unit constant by
  exact name first (so `round=inf` is `AV_ROUND_INF`), then decimal values
  range checked as doubles and rounded with `llrint` (`round=2.5` is 2,
  `round=5.4` is out of range), the words `default`, `max`, `min`, `none` and
  `all` (-1), and the `strtod` spellings `inf`/`infinity` (out of range) and
  `nan` (invalid).
- `start_time` takes decimal values and the same words (`min` is `-DBL_MAX`).
- `round=4` is accepted, as in Native: `av_rescale_rnd` then returns
  `AV_NOPTS_VALUE` for every timestamp, so every frame is discarded.

Native statuses and messages are kept, before any input or output opens:

| Case | Status | Message |
|---|---|---|
| Unknown option | 8 | `Error applying option '<name>' to filter 'fps': Option not found` |
| `round` outside 0..5, `eof_action` outside 0..1, infinite `start_time` | 222 | `Error applying option '<name>' to filter 'fps': Result too large` |
| Unknown names, empty or NaN values | 234 | `Error applying option '<name>' to filter 'fps': Invalid argument` |
| A positional value after a keyed one or after the four shorthand options | 234 | `No option name near '<rest>'` |
| `enable=` (no timeline support) | 176 | `Timeline ('enable' option) not supported with filter 'fps'` |

## Configuration

`config_props` is ported as written:

- The `fps` string is parsed with the `eval.c` grammar after removing
  whitespace, with the variables `source_fps` (`av_q2d` of the input link
  frame rate: infinite for `1/0`, NaN for `0/0`), `ntsc` (30000/1001), `pal`
  (25), `film` (24) and `ntsc_film` (24000/1001), and the eval constants `E`,
  `PI`, `PHI` and `QP2LAMBDA`.
- Only the IEEE subset is accepted: decimal numbers, the `inf`/`infinity`/`nan`
  spellings, the constants, parentheses, unary signs and `+ - * /`. Its results
  do not depend on the numeric profile. Functions, `^`, `;`, SI, binary and dB
  postfixes and hexadecimal numbers are refused.
- `frame_rate = av_d2q(res, INT_MAX)` and `time_base = av_inv_q(frame_rate)`.
- `start_time`, when set (not `DBL_MAX` nor `AV_NOPTS_VALUE`), becomes
  `first_pts = (int64_t)(start_time * AV_TIME_BASE)`; `in_pts_off` and
  `out_pts_off` are `av_rescale_q_rnd(first_pts, AV_TIME_BASE_Q, link time
  base, round | AV_ROUND_PASS_MINMAX)`, and `next_pts` starts at
  `out_pts_off`.

Configuration errors keep Native's status (234) and message:

| Case | Message |
|---|---|
| `av_expr_parse` failure | `Undefined constant or missing '(' in '<rest>'`, `Missing ')' in '<rest>'` |
| NaN result (`fps=nan`, `fps=0/0`, `source_fps` of `0/0`) | `Failed to configure output pad on Parsed_fps_<index>` |
| `start_time * AV_TIME_BASE` outside int64 | `Start time <%f> cannot be represented in internal time base` |
| Zero, negative, tiny or infinite rate, and `source_fps` of `1/0` (after `setpts=strip_fps=1`) | `The encoder timebase is not set.` |

The last row is raised by the planner when the invalid time base reaches an
output: Native fails when the encoder opens. Native creates an empty output
file there; the candidate opens none.

A stripped input frame rate alone is not an error: `vf_fps` reads the input
frame rate only for `source_fps`, so `setpts=PTS:strip_fps=1,fps=10` converts
normally from the input time base, as in Native.

## Conversion

`read_frame`, `write_frame`, `shift_frame` and `update_eof_pts` are ported
literally. Each frame is converted on arrival to `out_pts_off +
av_rescale_q_rnd(pts - in_pts_off, input, output, round |
AV_ROUND_PASS_MINMAX)`; at most two frames are buffered. `write_frame`:

- sets `next_pts` from the first timestamped frame, discarding leading frames
  without a timestamp;
- drops the first frame when the second one's pts is at most `next_pts`, or
  when the EOF timestamp is at most `next_pts`;
- otherwise outputs the first frame at `next_pts++` with duration 1.

The EOF timestamp is rescaled with the `round` method, or `AV_ROUND_UP` for
`eof_action=pass`. Once the buffer is empty the output gets the input status
with `next_pts` (or no timestamp when no frame was ever timestamped).

`push` and `end` run the `activate` loop with a wanting output and yield one
output per `write_frame`, lazily: a long duplication run never queues copies.
The actors emit one output per activation and re-mark themselves at priority
100 when the output still wants frames or input is pending
(`ff_inoutlink_check_flow`), exactly as `activate` does after a write. The
converter keeps 96 scalar bytes plus the payload of at most two frames; the
actors hold the two input leases and release them when frames are dropped, at
EOF and at disposal.

## CLI

`createTimedVideoBackend` runs `fps` on declared rawvideo with `-vf` and simple
`-filter_complex` chains on every scheduler, with the existing `-ss`, `-t`,
`-to`, `-frames:v`, `-r` and `-fps_mode
auto/cfr/vfr/passthrough` handling: the output stages read the sink clock the
planner propagated. `pad` accepts frames that reach it through `fps` as
forwarded decoder frames (Native's `fps` hands on references, which `pad`
copies).

Refused with `unsupported-filter` (exit 1) before any input or output opens:

- `fps` expressions outside the IEEE subset, `round`/`eof_action`/`start_time`
  expressions other than literals and words, negative `start_time` values (the
  timed output stages do not reproduce negative timestamps), quoting or
  escaping, option files (`/fps=...`) and the generic `threads`,
  `thread_type` and `extra_hw_frames` options;
- `fps` after a filter whose output time base is invalid (an earlier zero or
  infinite rate);
- runtime commands addressed to `fps` on the actor command API;
- graphs with several inputs, outputs, split or join filters on the timed
  backend (`fps in graphs with several inputs, outputs, split or join filters
  is not implemented`);
- every `fps` on `createMediaBackend` (linear, frame-graph and replay paths):
  `fps is implemented only on the timed video backend with declared rawvideo
  input`.

The pull scheduler's spools count every event of a stream (`maxEvents`):
upsampling produces more events than frames read, so the budget must cover the
output frame count.

## Evidence

- `tests/unit/video-fps.test.ts`: `av_rescale_rnd` against vectors from the
  upstream function compiled with clang, hand-derived `vf_fps` traces
  (decimation, duplication, both EOF actions, `round=down`, leading frames
  without timestamps, `start_time` offsets, an empty stream), bounded state (at
  most two frames, `stateBytes`, every frame released once, the byte budget),
  abort handling, option parsing with Native statuses, the configured clocks
  and planner errors, and the refusals on every other path, for commands,
  multi-input and split graphs and negative `start_time`.
- `tests/differential/fps.test.ts`: `gray`, `yuv420p` and `rgb24` 8x6 sources
  at 25, 30000/1001 and 7/3 fps with 0, 1, 2 and 12 frames; twenty-eight
  chains (`fps=1`, `10`, `24`, `50`, `30000/1001`, `ntsc`, `source_fps*2`,
  every `round`, both `eof_action` values, `start_time`, `round=4`,
  `setpts=2*PTS` and `0.5*PTS` before `fps`, `trim` and `select` before and
  after it, `scale`, `pad` and `fade` after it, two chained `fps`); fifteen
  profiles (input `-ss`/`-t`/`-to`, output `-ss`/`-t`/`-to`, `-frames:v`,
  `-r 30`, `-r 7`, every `-fps_mode`, `-r 15` with `cfr`), four rotating
  sources per chain and profile: 1680 comparisons on the activation and pull
  schedulers and 420 on each of producer, read-frames, queued and scheduled,
  alternating framecrc and rawvideo and `-vf` and `-filter_complex`. Then 25
  syntax spellings, 49 Native option and configuration errors on a 12-frame
  and an empty source, and the refusals above.
- `tests/integration/fps-r2.test.ts`: 72 workerd runs over R2 input, R2 spool
  stores and R2 output match Native, an injected R2 publication fault rolls
  back and keeps the previous object, and refusals and option errors create no
  object.
- `tests/unit/video-operator-registry.test.ts` runs the `fps` examples on the
  actor and timed paths and checks the rejection on the linear, graph and
  stream paths.
