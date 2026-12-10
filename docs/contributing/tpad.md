# tpad

`tpad` pads a video stream in time: it delays the start and extends the end
with solid-colour or cloned frames, as in `-vf tpad=start=2`,
`-vf tpad=stop=-1:stop_mode=clone` or `-vf tpad=start_duration=0.5:color=0x4080c0`
(Native `libavfilter/vf_tpad.c`). The descriptor is
`packages/avfilter/src/video-ops/tpad.ts` and the converter is
`packages/avfilter/src/video-tpad.ts`. Padded frames are filled with `pad`'s
`ff_draw_color` and `ff_fill_rectangle` code (`padColorBytes` and
`padFilledFrame` in `packages/avfilter/src/video-pad.ts`). Provenance is
recorded in `packages/avfilter/NOTICE-TPAD`.

`tpad` is the second video operator with the role `rate` (see
[fps](fps.md) and [Video filter registry](video-filter-registry.md#roles)).
It keeps its input clock (`rateClock` returns the input time base and frame
rate) and needed three additions to the rate contract, none special-cased by
name:

- A rate output may be a generated frame (`generated`, a new
  `VideoFrameData` with no pushed frame behind it) and may carry a `duration`
  in the output clock. An absent duration is 1 (fps); `null` keeps the pushed
  frame's own duration. `rateOutputEvent` builds the frame event for both
  executors. Converters that generate frames receive the negotiated
  `geometry` and `maxFrameBytes` in their options.
- A converter may implement `activate(port, wanted)`: one Native `activate`
  call with the output's `frame_wanted` state, consuming input frames and
  acknowledging the input status through the port. The activation actors use
  it instead of `push`/`end` when present. A converter whose `activate`
  ignores a non-EOF input status sets `ignoresInputErrors`; the timed
  executor then passes an error end through without calling `end`.
- `validate` is allowed on rate operators (the add-mode format refusal), and
  two new descriptor members inform the command planner: `unbounded(step)`
  (`stop=-1`) and `generates(step)` (add mode).

## Syntax

Options follow Native's `tpad_options` and `ff_filter_opt_parse`:

| Option | Value | Default |
|---|---|---|
| `start` | int 0 to INT_MAX | 0 |
| `stop` | int -1 to INT_MAX (-1 pads without end) | 0 |
| `start_mode`, `stop_mode` | `add`, `clone` or 0 to 1 | `add` |
| `start_duration`, `stop_duration` | duration (`av_parse_time`), 0 to INT64_MAX microseconds | 0 |
| `color` | `black`, `0xRRGGBB[AA]`, `#RRGGBB[AA]`, optional `@alpha` | `black` |

- `tpad` declares no shorthand, so `ff_filter_opt_parse` takes the option
  order: positional values follow `start:stop:start_mode:stop_mode:start_duration:stop_duration:color`
  until the first `key=value` (the pinned binary rejects an eighth value with
  `No option name near`). A later value wins. Whitespace around keys and
  values and a trailing `:` are accepted (the `trim` scanner).
- `start`, `stop` and the modes follow `set_string_number`: the `add`/`clone`
  constants by exact name for the modes, decimal values range checked as
  doubles and rounded with `llrint` (`start=2.5` is 2), the words `default`,
  `max`, `min`, `none` and `all` (-1: `stop=all` pads without end, `start=all`
  is out of range), and the `strtod` spellings `inf` (out of range) and `nan`
  (invalid).
- Durations use the `trim` duration scanner (`0.5`, `40ms`, `0.2s`); a
  colon-separated `HH:MM:SS` value cannot be written unquoted, and quoting is
  refused.

Native statuses and messages are kept, before any input or output opens:

| Case | Status | Message |
|---|---|---|
| Unknown option | 8 | `Error applying option '<name>' to filter 'tpad': Option not found` |
| `start` below 0, `stop` below -1, modes outside 0..1, negative durations, durations overflowing int64 microseconds | 222 | `Error applying option '<name>' to filter 'tpad': Result too large` |
| Unknown names, empty or NaN values, malformed durations or colours | 234 | `Error applying option '<name>' to filter 'tpad': Invalid argument` |
| A positional value after a keyed one or after the seven options | 234 | `No option name near '<rest>'` |
| `enable=` (no timeline support) | 176 | `Timeline ('enable' option) not supported with filter 'tpad'` |

## Formats and configuration

`query_formats` is ported as written: when `needs_drawing` is true (an add
mode with a nonzero count or duration) the link negotiates
`ff_draw_supported_pixel_formats(0)` (`padNativePixelFormats`), and every
format otherwise. Drawing runs only in the formats `pad` certifies: `gray`,
`yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `nv12`, `rgb24`, `bgr24`, `rgba`
and `bgra`; any other negotiated format with add mode is refused at plan time
(`validate`). Clone-only and pass-through `tpad` takes every format the
timed paths already carry.

`config_input`:

- A nonzero duration replaces its count with
  `av_rescale_q(duration, frame_rate, 1/AV_TIME_BASE)` (rounded to nearest),
  so `start_duration=0.5` is 13 frames at 25 fps and `1.04` is 2 frames at
  7/3 fps. A duration of 0 keeps the count.
- `ff_draw_color` is `padColorBytes` of the negotiated format (BT.601 MPEG
  range for YUV, full range for gray, identity for RGB).
- The link frame rate must be known and positive: `av_rescale_q` with an
  unknown `1/0` or `0/0` rate (after `setpts=strip_fps=1`) is refused. Counts
  that do not fit the `int` fields (`start_duration=100000000`) are refused
  too, because Native truncates them.

## activate

`activate` is ported as written (`src/video-tpad.ts`):

1. A closed output closes the input (`FF_FILTER_FORWARD_STATUS_BACK`, in the
   executors).
2. While no input frame is queued (the peeked first frame counts), the input
   EOF is acknowledged: without any padding the output gets EOF at once with
   the input timestamp; otherwise `s->pts += eof_pts`. Any other status is
   acknowledged and ignored, as Native's `if (status == AVERROR_EOF)` is the
   only branch: it is not forwarded, `s->pts` is unchanged, and `activate`
   carries on. The timed executor passes an input error end through without
   stop padding; on the actors the output gets no status (the request after
   it reaches no source) and the job fails on the source error.
3. Start add frames are emitted only while the output wants a frame: filled,
   `pts = s->pts`, `duration = av_rescale_q(1, 1/frame_rate, time_base)`, and
   `s->pts` advances by that duration.
4. Start clone frames copy the peeked first input frame (`cache_start`); an
   input that ends first gives EOF with timestamp 0.
5. Once the start padding is done, input frames pass with `pts += s->pts` and
   their own duration; in stop clone mode the last one is kept as
   `cache_stop`.
6. After EOF, stop add frames are filled and stop clone frames repeat
   `cache_stop` (without any input frame the output ends at once), each with
   the padded duration; `stop=-1` never ends. The output EOF timestamp is
   `s->pts`.

The activation actors call `activate` once per activation with the output's
`frame_wanted` state and do not re-mark the node, as Native does not. The
timed (pull) executor drives the same calls through `push` and `end` with an
always-wanting output and yields outputs lazily. Both hold at most two input
frames: the peeked first frame and `cache_stop`. Generated frames are
allocated per output, as `ff_get_video_buffer` does, so an endless stop under
`-frames:v` never grows.

## Start padding without input frames

When the input ends before its first frame reaches `tpad`, the number of
start add frames Native emits depends on how many activations found the
output wanting a frame before the EOF status arrived. That follows the CLI's
activation order: whether the graph was configured at EOF, whether `tpad`
feeds the buffer sink directly, and the output filters the CLI inserts (the
`trim` for output `-ss`/`-t`/`-to`). The runtime does not reproduce that order,
so:

- `tpad` in add mode (start or stop) on an input that decodes no frame is
  refused before any output opens (`tpad generating frames for an input
  without decoded frames is not implemented`), since the graph is then
  configured at EOF;
- start add padding whose input delivers no frame to `tpad` after decoding
  some (an upstream `select`, `trim` or `fps` dropped them all) fails when the
  EOF reaches `tpad` (`tpad start padding of an input that ends before its
  first frame is not implemented`, exit 1): the output is staged and rolled
  back, never published.

Clone-only `tpad` on such inputs is deterministic and matches Native (no
frames, EOF 0 or `s->pts`).

## CLI

`createTimedVideoBackend` runs `tpad` on declared rawvideo with `-vf` and
simple `-filter_complex` chains on every scheduler, with the existing `-ss`,
`-t`, `-to`, `-frames:v`, `-r` and `-fps_mode auto/cfr/vfr/passthrough`
handling: padded frames carry their durations to the sink clock.

Refused with `unsupported-filter` (exit 1) before any output opens:

- named colours other than `black`, expression counts and modes, quoting or
  escaping, option files (`/start=...`) and the generic `threads`,
  `thread_type` and `extra_hw_frames` options;
- unknown or invalid link frame rates and counts beyond `INT_MAX`;
- add mode in a negotiated format outside the certified list;
- `stop=-1` (or `stop=all`) without an output `-frames:v`, `-t` or `-to`
  bound: the command could never finish (`tpad without end (stop=-1) is
  implemented only with an output -frames:v, -t or -to bound`);
- add mode on an input that decodes no frame (above): decided after the input
  is opened and probed for its decoded frame count;
- `pad` after `tpad` on odd-height vertically subsampled frames, which Native
  pads in place in `tpad`'s own buffers;
- runtime commands addressed to `tpad` on the actor command API;
- graphs with several inputs, outputs, split or join filters on the timed
  backend;
- every `tpad` on `createMediaBackend`: `tpad is implemented only on the
  timed video backend with declared rawvideo input`.

## Evidence

- `tests/unit/video-tpad.test.ts`: option parsing with Native statuses,
  `needs_drawing`, counts with `av_rescale_q` rounding at 25, 30000/1001 and
  7/3 fps, padded durations, clock refusals, hand-derived `vf_tpad` traces
  (start add and clone, stop add and clone, both ends, immediate EOF without
  padding, start clone and stop clone without input), the `frame_wanted`
  activate call, a non-EOF input status acknowledged and ignored as
  `vf_tpad.c` does (no forwarding, no stop padding, `s->pts` unchanged) on the
  converter, the actors and the timed executor, the start-padding refusal,
  Native fill bytes, registration,
  format and command refusals, and the two-frame retention bound of an
  endless stop through 1000 outputs and through the actors.
- `tests/differential/tpad.test.ts`: `gray`, `yuv420p` and `rgb24` 8x6 and
  7x5 sources at 25, 30000/1001 and 7/3 fps with 0, 1, 2 and 12 frames;
  thirty chains (add and clone at both ends, durations 0.5 and 1.04,
  colours with alpha, positional options, durations overriding counts, and
  `tpad` before and after `fps`, `trim`, `setpts`, `select`, `pad`, `fade`
  and `format`); fifteen profiles (input `-ss`/`-t`/`-to`, output
  `-ss`/`-t`/`-to`, `-frames:v`, `-r 30`, `-r 7`, every `-fps_mode`, `-r 15`
  with `cfr`), four rotating sources per chain and profile: 1791 rows on the
  activation and pull schedulers and 448 on each of producer, read-frames,
  queued and scheduled. Rows whose input decodes no frame, or whose start add
  padding receives no frame, counted with Native, expect the refusals above.
  Then 96 add-mode runs in `yuva420p`, `nv12` and `bgra`, 126 endless-stop
  runs under `-frames:v`, `-t` and `-to` on all six schedulers, 22 syntax
  spellings, 33 Native option errors on a 12-frame and an empty source, and
  the refusals above.
- `tests/integration/tpad-r2.test.ts`: 72 workerd runs over R2 input, R2 spool
  stores and R2 output match Native, an injected R2 publication fault rolls
  back and keeps the previous object, and refusals and option errors create
  no object and leave a published one unchanged.
