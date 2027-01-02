# yadif

`yadif` deinterlaces video ("yet another deinterlacing filter", Native
`libavfilter/vf_yadif.c` with `libavfilter/yadif_common.c`), as in
`-vf yadif`, `-vf yadif=1` or `-vf yadif=mode=send_field:parity=bff`. The
descriptor is `packages/avfilter/src/video-ops/yadif.ts`; the pixel kernel and
the converter are in `packages/avfilter/src/video-yadif.ts`. It reuses the
activation driver of `reverse` and `loop`
(`packages/avfilter/src/video-frame-buffer.ts`). Provenance is recorded in
`packages/avfilter/NOTICE-YADIF`.

The converter is also the `YADIFContext` machinery of [bwdif](bwdif.md):
`createYadifCommonConverter` takes the filter name and its `filter()`
callback, and `parseYadifCommonOptions` takes the option table. It tracks
`current_field` as `yadif_common.c` does; only bwdif reads it.

## Options

`ff_yadif_options`, positionally in this order or by name:

| Option | Values | Default |
|---|---|---|
| `mode` | `send_frame` 0, `send_field` 1, `send_frame_nospatial` 2, `send_field_nospatial` 3 | 0 |
| `parity` | `tff` 0, `bff` 1, `auto` -1 | -1 |
| `deint` | `all` 0, `interlaced` 1 | 0 |

A value is a unit constant of that option, or a number. The number can be a
decimal literal, `inf`, or one of `default`, `max`, `min`, `none` or `all`
(`all` is -1). It is range-checked as a double and then stored with `llrint`:
`mode=2.5` is 2, `mode=2.6` is 3, and `mode=3.4` fails. These errors match
Native's status and message:

| Case | Status | Message |
|---|---|---|
| Extra positional value, or a positional value after a named one | 234 | `No option name near '<rest>'` |
| Unknown option | 8 | `Error applying option '<name>' to filter 'yadif': Option not found` |
| Out of range (`mode=4`, `parity=inf`, `deint=1.5`, `yadif=all`) | 222 | `... Result too large` |
| Empty, undefined name or constant of another unit (`mode=`, `mode=bad`, `yadif=tff`, `parity=nan`) | 234 | `... Invalid argument` |
| Fewer than 3 columns or lines | 234 | `Video of less than 3 columns or lines is not supported` |

These are refused with `unsupported-filter` before any output opens, although
Native accepts them:

- `enable=`. Native's internal timeline passes `cur` through when disabled.
- The generic `threads`, `thread_type` and `extra_hw_frames` options.
- General expressions such as `mode=send_field+1`.
- Quoting, and `/option` file values.

## Execution

`yadif` is a video operator with role `rate` on the activation actors and the
timed executor (`chainOnly`, `refusesCommands`; see
[Video filter registry](video-filter-registry.md#roles)). On the CLI it runs
through `createTimedVideoBackend` with declared rawvideo input. The media
backend refuses it before reading any input, with
`yadif is implemented only on the timed video backend with declared rawvideo input`.
That backend covers the linear, frame-graph and replay paths and every decoded
input, including H.264 and MP4. Graphs with several inputs, outputs, `split` or
join filters are refused, like the other rate operators.

### Clock

`ff_yadif_config_output_common` sets the output link clock:

- The time base is `av_reduce(tb.num, 2 * tb.den, INT_MAX)`, with
  `pts_multiplier` 2.
- If that reduction is inexact, the time base is left unchanged with
  `pts_multiplier` 1. This is Native's `Cannot use exact output timebase`.
- The frame rate is doubled with `av_mul_q` in the `send_field` modes. Those
  modes refuse an unknown input frame rate.

### Frames

The converter ports `ff_yadif_filter_frame` and `ff_yadif_request_frame`
under libavfilter's default `activate`:

1. Each queued input frame shifts `prev`, `cur` and `next`. The first frame
   is cloned as `cur`, so nothing leaves until a second frame (or EOF)
   arrives.
2. A pending second field (from `send_field`) leaves first, whether on the
   next input frame or on an output request.
3. With `deint=interlaced` and a progressive `cur`, a clone of `cur` leaves
   with its pts and duration multiplied by `pts_multiplier`.
4. Otherwise the first field leaves:
   - Its pixels come from `filter()` with parity `tff ^ 1`.
   - Its pts is `pts * pts_multiplier`.
   - Its duration is multiplied by `pts_multiplier` in the `send_frame`
     modes, and halved in `send_field` when `pts_multiplier` is 1.
   - The `send_field` modes then set `frame_pending`. The second field has
     parity `tff`, pts `cur + next` (halved with multiplier 1) and `cur`'s
     duration.
5. The input status reaches `request_frame` through `forward_status_change`,
   which keeps calling it until the status is acknowledged:
   - A pending field leaves first.
   - Then an EOF with a `cur` clones `next` with pts `next * 2 - cur` and
     filters it once.
6. Later output requests emit any pending field. After that the output EOF
   carries `guess_status_pts`: the input link's current pts (the EOF
   timestamp, or the last frame's) rescaled to the output time base. A
   non-EOF input status is forwarded without flushing.

`tff` is `parity ^ 1`. With `parity=auto` it comes from the frame's flags, and
a progressive frame counts as top field first. Every output frame is newly
allocated and tight. One Native `activate` can emit two frames, the pending
field and the next first field; here they leave on consecutive steps, in the
same order.

### Pixels

`filter()` handles every plane of the tight output:

- Rows where `(y ^ parity) & 1` is set are interpolated by `filter_slice`.
  Rows 1 and `h - 2` use mode 2, and `prefs`/`mrefs` are mirrored at the
  plane edges. The other rows are copied from `cur`.
- The `FILTER` macro is ported as written. The `CHECK(-1)` step runs
  `CHECK(-2)` only when it improves the spatial score, and `CHECK(1)` nests
  `CHECK(2)` the same way. The `mode & 2` guard and the final clamp follow.
- The spatial check runs exactly for `3 <= x < w - 3`. Together,
  `filter_line_c` and `filter_edges` cover exactly that range at either depth
  (`MAX_ALIGN / df`).
- Slices cut rows only, so the result does not depend on `-filter_threads`.
  The differential tests still pin Native to one filter thread.

The formats declared are `vf_yadif.c`'s `pix_fmts` in order, with the
native-endian `le` names. The converter runs only the eight-bit planar
storages here: gray, yuv420p, yuv422p, yuv444p, yuva420p and gbrp, plus the
yuvj links. Any other negotiated format is refused by name before output. This
includes gbrap, which Native picks for argb, rgba, abgr and bgra input, and the
9- to 16-bit formats, which have no storage here. The 16-bit row kernel is the
same code over 16-bit samples. Only the unit tests cover it, against a naive
restatement.

### Interlaced flags

Native reads `AV_FRAME_FLAG_INTERLACED` and `AV_FRAME_FLAG_TOP_FIELD_FIRST`
only for `parity=auto` and `deint=interlaced`. The timed backend's sources are
declared rawvideo, which is always progressive here: `-top` and container field
orders are not accepted. The field filters (weave, doubleweave, telecine,
setfield, setparams) set both flags on the timed frame events, and both
executors pass the `interlaced` and `topFieldFirst` accessors of
`VideoRateConverterOptions`. `parity=auto` takes the top-field flag of an
interlaced `cur` (tff for progressive frames) and `deint=interlaced`
deinterlaces flagged frames, as `yadif_common.c` does. Every output clears the
interlaced flag and keeps `cur`'s top-field flag. The flags are exact only when
they travel as Native sets them: with `parity=auto` or `deint=interlaced`, the
plan-time `upstreamStep` refuses a rate operator outside the field family
between a flag setter and yadif (`requireFieldFlags`, for example
`yadif after tmix on frames with field flags set upstream is not implemented`).
`tests/differential/video-field-filters.test.ts` compares these chains with
Native on every scheduler.

### Memory

The converter holds at most `prev`, `cur` and `next`, plus the arriving frame
before `filter_frame` frees the old `prev`. Each is accounted (payload bytes,
48 scalar bytes) against the state budget. The timed executor passes
`min(maxStateBytes, maxSyncResidentBytes)` and the actors pass
`maxRetainedFrameBytes`. A frame beyond the budget is refused with
`resource-budget`, and output frames are checked against `maxFrameBytes`.

## Not covered

- framemd5. The timed backend's muxer writes framecrc and rawvideo only. The
  per-frame CRCs and raw bytes are compared instead.
- y4m input. There is no yuv4mpegpipe demuxer.
- yuvj rawvideo input. The timed backend does not declare it, even for
  `null`.
- H.264 and other decoded inputs. The media backend refuses `yadif`, as above.
- Interlaced sources, the timeline, and closed captions (ccfifo; no source
  carries A53 side data here).

## Tests

- `tests/unit/video-yadif.test.ts`: the row kernel against a naive
  restatement of `FILTER` over the literal `filter_line_c`/`filter_edges`
  ranges at both depths, and whole planes of every storage with unequal
  strides. It also covers option parsing and statuses, the clock, the
  geometry refusal and the registry entry. The converter is checked against
  a naive restatement of `yadif_common.c` (every mode, parity and deint,
  1–6 frames) as well as `pts_multiplier` 1, the interlaced refusal,
  `activate(port, wanted)` with pending fields, non-EOF statuses and the
  state budget.
- `tests/differential/video-yadif.test.ts`: checked against the pinned
  Native binary on all six timed schedulers. It covers 1452 rotating rows
  of 33 chains × 11 time profiles, 896 scoped-spelling runs, 12 syntax
  spellings, 16 option errors, the small-size failure, refusals (timed,
  media and H.264), and format negotiation from the 14 executable rawvideo
  formats.
