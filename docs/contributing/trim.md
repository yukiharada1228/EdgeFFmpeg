# trim

`trim` keeps one contiguous section of a video stream and drops the rest. Kept
frames pass unchanged, with their original timestamps (Native
`libavfilter/trim.c`, a metadata-only filter). The descriptor is
`packages/avfilter/src/video-ops/trim.ts`. The int64 selection engine is
`packages/avfilter/src/frame-trim.ts`, and the option scanner it shares with
`atrim` is `packages/avfilter/src/trim-options.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-TRIM`.

`trim` is a video operator with the role `select` (see
[Video filter registry](video-filter-registry.md#roles)). The role is allowed
only on the `actor` and `timed` paths. The descriptor's `selector(step, timeBase)`
returns a fresh frame selector for one instance, and the executors read only
that selector. Nothing is special-cased by the name `trim`.

## Syntax

Options follow Native's `trim_options` and `ff_filter_opt_parse`:

| Option | Alias | Value | Range |
|---|---|---|---|
| `start` | `starti` | time duration (`[-]S[.frac][s\|ms\|us]`; `HH:MM:SS` needs escaping and is refused) | signed 64-bit µs |
| `end` | `endi` | time duration | signed 64-bit µs |
| `start_pts` | | integer, in the input link time base | signed 64-bit |
| `end_pts` | | integer, in the input link time base | signed 64-bit |
| `duration` | `durationi` | time duration | ≥ 0 |
| `start_frame` | | integer | ≥ -1 |
| `end_frame` | | integer | ≥ 0 |

Positional values follow the shorthand order `start, end, start_pts, end_pts,
duration, start_frame, end_frame`. An alias that shares its field with the
previous option is skipped, so `trim=0.1:0.2` means `start=0.1:end=0.2`. After the
first `key=value`, a positional value is an error.

The other rules are the same as for [atrim](atrim.md):

- Whitespace around a key or a value is ignored.
- A trailing `:` ends the options.
- Durations follow `av_parse_time` (`- 0.1` is -0.1 s, and `--1.95` is 0.05 s).
- A repeated option or alias overrides the earlier value.
- When several start conditions are given, the earliest wins. When several end
  conditions are given, the latest wins.

The graph parser removes one quoting level first, as Native's does. So
`trim=start='0.1'` is accepted.

Invalid values fail with Native's status and message, before any output is
opened (`invalid-arguments`). Syntax errors are reported before value errors,
and values are applied in order:

| Input | Message | Exit |
|---|---|---|
| unknown option (`foo=1`) | `Error applying option 'foo' to filter 'trim': Option not found` | 8 |
| out of range (`end_frame=-1`, `start_frame=-2`, `duration=-1`), or a duration overflowing int64 microseconds (`start=9999999999999`, `end=99999999999999999999`; av_parse_time's ERANGE) | `Error applying option '<name>' to filter 'trim': Result too large` | 222 |
| unparsable duration (`duration=abc`, `start=`) or empty integer (`start_pts=`) | `Error applying option '<name>' to filter 'trim': Invalid argument` | 234 |
| positional value after a key or after the seventh value | `No option name near '<rest>'` | 234 |

The following are refused explicitly (`unsupported-filter`, exit 1, before any
output is opened). The messages use atrim's wording:

- Integer values that are not plain decimal literals (`1.5`, `1e3`,
  expressions): `Only integer trim <name> values are implemented`. Native
  evaluates these as expressions.
- Integer literals beyond ±2^53: `trim <name> beyond 2^53 is not implemented`.
- A second quoting or escaping level (`'` or `\` left after the graph parser):
  `Quoted or escaped trim options are not implemented`.
- The generic options `enable`, `threads`, `thread_type` and
  `extra_hw_frames`: `trim generic option <name> is not implemented`. Native
  rejects `enable=` for trim as well.

## Selection

`configureVideoTrim` follows `config_input`:

- `start`, `end` and `duration` are rescaled from microseconds into the input
  link time base with `av_rescale_q`: NEAR_INF rounding, with negative
  halfway values rounding away from zero. A rescale that overflows int64
  yields INT64_MIN. That value is `AV_NOPTS_VALUE`, so the window stays unset.
- `start` lowers `start_pts`, and `end` raises `end_pts`.
- The option sentinels are kept: `start`/`end` INT64_MAX, `start_pts`/`end_pts`
  `AV_NOPTS_VALUE`, `start_frame` -1 and `end_frame` INT64_MAX.

`createVideoTrimSelector` follows `trim_filter_frame` and returns `keep`,
`drop` or `eof` for each arriving frame:

- The frame counter counts every frame that arrives before the end, dropped
  frames included.
- `first_pts` is set by the first frame that passes the start check and has a
  timestamp.
- A frame without a timestamp never satisfies `start_pts`, `end_pts` or
  `duration`. A start condition on pts therefore drops it, and an end condition
  on pts or duration ends the section at it. The frame-number conditions still
  apply to it.
- `eof` drops the deciding frame. Every later frame is dropped without being
  counted.

The selector's state is three int64 values and a flag (32 bytes). It holds no
frames: a kept frame moves on as the executors move any frame, and a dropped
frame is released at once.

## Execution

- **Activation actors** (`packages/avfilter/src/activation/actors.ts`). These
  follow `activate`. A closed output is forwarded back to the input. Frames
  are consumed until one passes. On the end decision, the input link is closed
  (`ff_inlink_set_status`) and the output gets EOF with the deciding frame's
  timestamp (`ff_outlink_set_status`; no timestamp leaves the link's current
  one). An upstream status passes on with the input link's current timestamp.
- **Timed executor** (`packages/avformat/src/actor-video/execute.ts`). This
  makes the same decisions on the pull stream. On the end decision, it returns
  the upstream iterator, so the source stops being read. It then yields an
  `eof` end with `rawPts` set to the deciding frame's timestamp. `pts` falls
  back to the last kept timestamp.

The EOF timestamp reaches `setpts` (`trim=…,setpts=PTS-STARTPTS` rebases it)
and the sink. The output's final frame duration and the `-r` CFR tail then
follow the same path as any other EOF. The comparisons below cover both.

The timed planner's input `-ss`/`-t`/`-to` stage was an internal pseudo node
also named `trim`. It is now `#ptsfloor`, and its behaviour is unchanged: it
drops frames before timestamp zero and forwards statuses. The rename lets the
real filter use the name `trim`.

A trim can close its input while the scheduled (`producer`, `scheduled`)
physical input pump is still delivering. Before this change, the input group's
own stop reason could surface as a failure (`Physical input no longer needed`).
`queued-actor-delivery.ts` now treats a caller's own abort as the caller's to
report, as `submitControl` already did.

## CLI

`trim` runs through `createTimedVideoBackend`, with declared rawvideo input,
rawvideo or framecrc output, and `-vf` or a simple `-filter_complex`. All six
schedulers are covered: `pull` (timed executor), `producer` (the default),
`activation`, `read-frames`, `queued` and `scheduled`.

Supported combinations:

- trim alone, or chained with other trims;
- `setpts` before or after it;
- stateless frame, identity and resize operators (`scale`, `format`,
  `hflip`, `vflip`, …) on either side;
- input `-ss`/`-t`, output `-ss`/`-t`/`-to`, `-frames:v` and `-r`.

Refused as `unsupported-filter`, before any output opens:

- On the timed backend: graphs with several inputs, outputs, `split`/`hstack`/
  `vstack` or `nullsink` nodes, and commands with several input files:
  `trim in graphs with several inputs, outputs, split or join filters is not
  implemented`. Closing one branch while the others continue has no Native
  comparison yet.
- On `createMediaBackend` (the linear, frame-graph and replay paths): every
  `trim` in `-vf`, `-filter:v`, `-filter_complex` or `-lavfi`:
  `trim is implemented only on the timed video backend with declared rawvideo
  input`. This applies to declared rawvideo, to PNG, BMP, PBM and QOI image
  pipes (`image2pipe`, `*_pipe`) and to `-filter_complex`. Those image pipes
  are decoded by the media backend's linear paths and never reach the
  actor/timed executors. The check runs before any input is opened.

`compileVideoFilterChain`, `compileVideoFilterGraph` and
`createReplayVideoExecution` reject `trim` like any operator without those
paths (`Unsupported video filter`).

## Evidence

- `tests/unit/video-trim.test.ts`:
  - syntax, including shorthand order, aliases, overrides, whitespace and
    trailing `:`;
  - the Native messages, exit codes and diagnostics above, and the refusals;
  - atrim's messages on the shared scanner;
  - rescaling to 1/25, 1/1000 and 1/90000, rounding and the INT64_MIN overflow;
  - the earliest start and latest end;
  - the counter that includes dropped frames, `first_pts`, `duration`, and
    frames without timestamps;
  - the actor and timed EOF status timestamp, before and after `setpts`;
  - the closed and returned input;
  - path flags, and bounded state with no retained frames.
- `tests/unit/video-operator-registry.test.ts`: the trim examples run on
  `actor` and `timed` with identical frames and are rejected on `linear`,
  `graph` and `stream`. The `select` role rules are pinned.
- `tests/differential/trim.test.ts`, against the pinned Native build:
  - **Matrix.** Two rawvideo sources (yuv420p 8x6 at `-framerate 25`, rgb24 6x4
    at `-framerate 7`) × twenty chains × eleven time profiles (none, input
    `-ss`, `-t`, `-ss`+`-t`, output `-ss`, `-t`, `-to`, `-frames:v 3`, `-r 50`,
    `-r 10`, input `-ss` with `-r 30`) × framecrc and rawvideo output. Half the
    rows use `-vf` and half use `-filter_complex`. That is 880 commands per
    scheduler on each of the six schedulers, 5,280 comparisons in all. Every
    byte and every exit status matches.
  - **Syntax.** 16 whitespace, separator, positional and near-int64 duration
    forms on `pull` and `producer`.
  - **Invalid options.** 21 invalid forms, eight of them durations overflowing
    int64 microseconds, with matching exit codes (8, 222, 234) and no output
    opened. Two more forms fail in both builds.
  - **Refusals.** The refusals above, while Native succeeds: six on the timed
    backend on both schedulers, and eight on the media backend (rawvideo,
    `-filter_complex`, BMP, PBM, QOI and PNG pipes). The PNG rows use the
    pinned PNG CLI profile.
- `tests/integration/trim-r2.test.ts`: 160 workerd runs, with R2 input, R2
  spool stores for the timed backend and R2 output. They cover both sources,
  eight chains, five time profiles, `-vf` and `-filter_complex`, framecrc and
  rawvideo, and the `pull` and `producer` schedulers. All output hashes equal
  Native's and no spool object is left. Three refused combinations (a join
  graph, a non-literal value, and the media backend) leave no R2 output.

The pinned PNG filter oracle recipe (`tools/png-reference/filter.mjs`) predates `trim` and is
not rebuilt for it: `tests/unit/png-filter-reference.test.ts` leaves `select` operators out of
its every-operator check, because trim is refused for PNG input.

Not established:

- trim on image pipes, or anywhere on the media backend;
- trim within split, join or multi-input graphs;
- trim with `-copyts`, timeline commands or checkpointing;
- cross-platform certification.
