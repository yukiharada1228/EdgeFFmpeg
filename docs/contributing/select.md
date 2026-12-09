# select

`select` keeps or drops each video frame according to an expression. Kept
frames pass unchanged, with their original timestamps (Native
`libavfilter/f_select.c`, a metadata-only filter). The descriptor is
`packages/avfilter/src/video-ops/select.ts`, and the per-instance selector is
`packages/avfilter/src/frame-select.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-SELECT`.

`select` is the second video operator with the role `select` (see
[Video filter registry](video-filter-registry.md#roles)), after
[trim](trim.md). The role is allowed only on the `actor` and `timed` paths.
The descriptor's `selector(step, timeBase, numericProfile)` returns a fresh
selector for one instance. The executors call `selector.frame(pts, info)` for
every consumed frame, and they treat select like trim. Nothing is
special-cased by the name `select`.

## Syntax

Options follow Native's `select_options` and `ff_filter_opt_parse`:

| Option | Alias | Value | Default |
|---|---|---|---|
| `expr` | `e` | AVExpr over the variables below | `1` |
| `outputs` | `n` | integer in [1, INT_MAX] | `1` |

- Positional values follow the shorthand order `expr, outputs`. After the
  first `key=value`, a positional value is an error.
- Whitespace around keys and values is ignored, and a trailing `:` ends the
  options.
- A repeated option or alias overrides the earlier value.
- The graph parser removes one quoting level, and the option parser removes
  a second one (`av_get_token`), as in Native. So `select='not(mod(n\,10))'`
  and `select=not(mod(n\,10))` both reach the expression as
  `not(mod(n,10))`. A `;` in an expression must be quoted in `-vf` and
  `-filter_complex`, as in Native.
- `outputs` is an `AV_OPT_TYPE_INT`: a decimal literal is range checked as a
  double and then rounded with `llrint`, so `n=1.4` is 1.

Invalid values fail with Native's status and message before any output is
opened (`invalid-arguments`). Syntax errors come first. Options are then
applied in order, and the expression is parsed last (`init`):

| Input | Message | Exit |
|---|---|---|
| unknown option (`foo=1`, `/foo=x`, `//e=x`) | `Error applying option 'foo' to filter 'select': Option not found` | 8 |
| `outputs` outside [1, INT_MAX] (`n=0`, `n=0.6`, `n=1e999`, `outputs=2147483648`, the option constants `n=none` (0) and `n=all` (~0, -1)) | `Error applying option '<name>' to filter 'select': Result too large` | 222 |
| unparsable `outputs` (`n=abc`, `n=`) | `Error applying option '<name>' to filter 'select': Invalid argument` | 234 |
| positional value after a key, or a third one | `No option name near '<rest>'` | 234 |
| expression parse error (`foo(`, empty, unknown names, unbalanced parentheses) | `Error while parsing expression '<expr>'` | 234 |

The following are refused (`unsupported-filter`, exit 1), before any output
is opened:

- An expression containing `scene` anywhere: `select scene detection is not
  implemented`. Native's `init` uses `strstr(expr, "scene")`, which switches
  `query_formats` to the scene-detection formats and computes a SAD score.
- An expression reading `concatdec_select`: `select concatdec_select is not
  implemented`. No concat demuxer is implemented; the variable would always be
  NaN.
- `outputs` other than 1 after rounding: `select with several outputs is not
  implemented`. Native fails a simple `-vf` with several outputs (234), but
  `-filter_complex` can use them.
- `outputs` values that are not decimal literals but could parse
  (`n=max`, `n=1+1`): `Only numeric select <name> values are implemented`.
- A known option or generic option prefixed with `/` (`/e=<path>`,
  `/n=<path>`, `/enable=<path>`): `select option /<name> (loading the value
  from a file) is not implemented`. fftools `filter_opt_apply` reads the
  value from the named file; the candidate reads no option files.
- The generic options `enable`, `threads`, `thread_type` and
  `extra_hw_frames`: `select generic option <name> is not implemented`. Native
  rejects `enable=` (select has no timeline).
- Expressions beyond the evaluator's limits (256 characters, nesting and
  operation bounds), or naming a Native function the evaluator lacks.
- Runtime commands: the actor command API (`sendFilterCommand`,
  `queueFilterCommand`, `setEnableCommand`, `setptsCommand` and the
  expression helpers) throws `select runtime commands are not implemented`
  for any non-`ping` command whose target names a select node, including
  `all`. The descriptor flag is `refusesCommands`.

## Selection

`createVideoSelectSelector` follows `config_input` and `select_frame`. The
variables are a `Float64Array` in f_select.c `var_names` order:

- `TB` is `av_q2d(tb)`, `num / den` as a double.
- At each frame: `pts` is `TS2D(pts)` (NaN without a timestamp) and `t` is
  `TS2D(pts) * av_q2d(tb)`, a double product. `start_pts` and `start_t` take
  the first values while they are NaN, so they stay NaN until a frame with a
  timestamp arrives.
- `n` is the number of consumed frames minus one.
- `key` is 1, `pict_type` is `I` (1), `interlace_type` is `PROGRESSIVE` (0),
  and `iw`/`ih` are the frame size. See *Decoders* below.
- The constants `I, P, B, SI, SP, BI` and `PICT_TYPE_*` are 1, 2, 3, 5, 6, 7.
  `config_input` never assigns `S` or `PICT_TYPE_S`, so both stay 0 in Native
  and here. `PROGRESSIVE`, `TOPFIRST` and `BOTTOMFIRST` are 0, 1, 2.
- `scene`, `view`, `concatdec_select` and the audio variables
  (`consumed_samples_n`, `samples_n`, `sample_rate`) are NaN.
- The decision: a result of 0 (or -0) drops the frame. NaN, negative and
  positive results keep it (one output), except a positive result that is 0
  as a float (`0 < res <= ~7.006e-46`, for example `1e-50`): `select_frame`
  computes `select_out = FFMIN(ceilf(res)-1, nb_outputs-1)`, `ceilf` takes a
  float, so `select_out` is -1 and `activate` reads `ctx->outputs[-1]`. The
  pinned build crashes (SIGSEGV, exit 139). The selector fails the command at
  that frame instead (`execution-failed`, exit 1, output aborted); `8e-46`
  rounds to the smallest float and keeps the frame as in Native.
- When the result is nonzero, `prev_selected_n`, `prev_selected_pts` and
  `prev_selected_t` take the current values and `selected_n` grows by one.
  `prev_pts` and `prev_t` always take the current values.

The expression runs on the repository AVExpr engine (`compileExpression`)
with the executor's numeric profile (`darwin-arm64` or `linux-x64`), as
`setpts` does. `st`/`ld` slots and `random` generators persist across frames.

State is constant: 40 doubles, the ten expression slots and the ten
generator states (`selectStateBytes`, 736 bytes). A dropped frame is released
at once.

## Decoders

Native reads `pict_type` and the key/interlace flags from the decoded frame.
The timed backend accepts declared rawvideo input only. rawvideo is an
`AV_CODEC_PROP_INTRA_ONLY` decoder, so `decode.c` gives each frame
`AV_FRAME_FLAG_KEY` and `AV_PICTURE_TYPE_I`. rawdec marks frames interlaced
only for `-top` or a container field order, and the timed backend accepts
neither. Filters copy these properties (`av_frame_copy_props`), so
`intraFrameInfo` supplies them on both executors. A frame marked interlaced
fails instead of guessing the field order.

BMP, PNG, QOI and PBM image pipes are also intra-only, but they are decoded
by `createMediaBackend`, which refuses every select (below). H.264 sources are
refused until the decoder's `pict_type` and key flags are wired through and
certified.

## Execution

Both executors run the select role that trim introduced:

- **Activation actors**: frames are consumed until one is kept. A closed
  output is forwarded back to the input. The input EOF passes on with the
  link's timestamp (`FF_FILTER_FORWARD_STATUS_ALL`). Select never ends its
  output early.
- **Timed executor**: the same decisions on the pull stream.

Gaps that select leaves are handled by the existing video-sync pipeline: CFR
output (`-fps_mode auto` for these muxers, `cfr`, `-r`) duplicates frames over
them, and `vfr`/`passthrough` keep the selected timestamps. No sync code is
specific to select.

## CLI

`select` runs through `createTimedVideoBackend`, with declared rawvideo
input, rawvideo or framecrc output, and `-vf` or a simple `-filter_complex`,
on all six schedulers. Supported neighbourhoods, as for trim: `setpts`
before or after, `trim` before or after, chained selects, and stateless frame,
identity and resize operators. Input `-ss`/`-t`, output `-ss`/`-t`,
`-frames:v`, `-r` and `-fps_mode` work.

Refused as `unsupported-filter`, before any output opens:

- On the timed backend: graphs with several inputs, outputs, split or join
  filters: `select in graphs with several inputs, outputs, split or join
  filters is not implemented`.
- On `createMediaBackend` (linear, frame-graph and replay paths, image pipes
  and the MP4/H.264 path): `select is implemented only on the timed video
  backend with declared rawvideo input`, before any input is read.

## Evidence

- `tests/unit/video-select.test.ts`: syntax, aliases, overrides, whitespace,
  trailing `:` and unquoting; every Native status (8, 222, 234) and message;
  every refusal; the bookkeeping of `n`, `selected_n`, `prev_selected_*`,
  `start_pts`/`start_t` and NaN timestamps; the decision rule; the frame
  properties and constants (including `S` = 0); `st`/`ld` and `random`;
  constant state over 10,000 frames; actor and timed runs with EOF
  forwarding; path flags; runtime-command refusals; no retained frames.
- `tests/unit/video-operator-registry.test.ts` (unchanged): the three select
  examples run on `actor` and `timed` with identical frames and are rejected
  on `linear`, `graph` and `stream`.
- `tests/differential/select.test.ts`, against the pinned Native build at
  test time:
  - **Expressions.** gray 8x6 at 25, yuv420p 8x6 at 30000/1001 and rgb24 6x4
    at 7/3 fps, with 0, 1 and 12 frames, × twenty-four expressions × framecrc
    and rawvideo, alternating `-vf` and `-filter_complex`: 432 comparisons on
    each of the six schedulers.
  - **Combinations.** The three 12-frame sources × ten chains (setpts after
    and before, trim before and after, chained selects, neighbours, `select=0`)
    × twelve time profiles (input `-ss`/`-t`, output `-ss`/`-t`/`-frames:v`,
    `-fps_mode cfr`/`vfr`/`passthrough`/`auto`, `-r 50`, `-ss` with CFR and
    `-frames:v`): 360 comparisons on each of the six schedulers.
  - **Syntax.** Thirteen option spellings on three schedulers.
  - **Invalid options.** Twenty forms through `-vf` and `-filter_complex`
    with Native's status, its message in Native's stderr and no output opened;
    four more fail in Native and are refusals here.
  - **Refusals.** Nine timed-backend refusals on three schedulers, and the
    media backend for rawvideo, `-filter_complex`, BMP, PBM, QOI, PNG and MP4
    input, while Native succeeds where it can run them.
- `tests/integration/select-r2.test.ts`: 60 workerd runs with R2 input, R2
  spool stores and R2 output, whose hashes equal Native's; a publication fault
  rolls back and keeps the earlier object; refusals and Native option errors
  open no output and leave a published object unchanged.

Not established:

- select on image pipes, H.264, or anywhere on the media backend;
- `scene`, several outputs, `concatdec_select`, interlaced input;
- select within split, join or multi-input graphs;
- select with `-copyts`, timeline or runtime commands, or checkpointing.
