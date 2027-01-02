# bwdif

`bwdif` deinterlaces video with the BobWeaver algorithm (Native
`libavfilter/vf_bwdif.c` with `libavfilter/bwdifdsp.c` and
`libavfilter/yadif_common.c`), as in `-vf bwdif`, `-vf bwdif=send_frame` or
`-vf bwdif=mode=send_field:parity=bff`. The descriptor is
`packages/avfilter/src/video-ops/bwdif.ts`; the row kernels and `filter()` are
in `packages/avfilter/src/video-bwdif.ts`. The frame window, field parity,
timestamps and EOF handling are the [yadif](yadif.md) converter
(`createYadifCommonConverter` in `packages/avfilter/src/video-yadif.ts`),
which bwdif shares with yadif through `YADIFContext` just as Native does.
Provenance is recorded in `packages/avfilter/NOTICE-BWDIF`.

## Options

`bwdif_options`, positionally in this order or by name:

| Option | Values | Default |
|---|---|---|
| `mode` | `send_frame` 0, `send_field` 1 | 1 |
| `parity` | `tff` 0, `bff` 1, `auto` -1 | -1 |
| `deint` | `all` 0, `interlaced` 1 | 0 |

Unlike yadif, `mode` defaults to `send_field` and stops at 1: the yadif
`*_nospatial` constants do not exist here (`mode=send_frame_nospatial` is
Native's `Invalid argument`, `mode=2` its `Result too large`). Values follow
the same AV_OPT_TYPE_INT rules as yadif (`parseYadifCommonOptions`): a unit
constant, a decimal literal, `inf`, or `default`, `max`, `min`, `none` or
`all`, range-checked as a double and stored with `llrint` (`mode=0.5` is 0,
`mode=0.6` is 1, `mode=1.6` fails). The statuses and messages are Native's:

| Case | Status | Message |
|---|---|---|
| Extra positional value, or a positional value after a named one | 234 | `No option name near '<rest>'` |
| Unknown option | 8 | `Error applying option '<name>' to filter 'bwdif': Option not found` |
| Out of range (`mode=2`, `bwdif=2`, `parity=inf`, `deint=1.5`, `bwdif=all`) | 222 | `... Result too large` |
| Empty, undefined name or constant of another unit (`mode=`, `mode=bad`, `bwdif=tff`, `parity=nan`) | 234 | `... Invalid argument` |
| Fewer than 3 columns or lines | 234 | `Video of less than 3 columns or lines is not supported` |
| A plane (`AV_CEIL_RSHIFT` chroma size) of fewer than 3 columns or 4 lines | 234 | `Video with planes less than 3 columns or 4 lines is not supported` |

The two size checks run in `config_props` in that order: the yadif common
check first, then the plane check on the negotiated format (so 5x6 yuv420p,
with 3x3 chroma, fails the second; 3x4 gray and 5x7 yuv420p run).

Refused with `unsupported-filter` before any output opens, although Native
accepts them: `enable=` (Native's internal timeline passes `cur` through), the
generic `threads`, `thread_type` and `extra_hw_frames` options, general
expressions such as `mode=send_frame+1`, quoting and `/option` file values.

`bwdif_cuda` and `bwdif_vulkan` are not in the pinned build (Native fails
with `No such filter`, status 8). They are unknown filters here as well and are
refused with `Unsupported video filter` before any output opens, on both
backends.

## Execution

`bwdif` is a video operator with role `rate` on the activation actors and the
timed executor (`chainOnly`, `refusesCommands`). On the CLI it runs through
`createTimedVideoBackend` with declared rawvideo input. The media backend
refuses it before reading any input, with
`bwdif is implemented only on the timed video backend with declared rawvideo input`.
That backend covers the linear, frame-graph and replay paths and every decoded
input, including H.264, MJPEG and MP4, so decoded inputs are refused like for
yadif and every other rate operator. Graphs with several inputs, outputs,
`split` or join filters are refused.

### Clock, frames and timestamps

These are yadif's, unchanged (see [yadif](yadif.md#clock)):
`ff_yadif_config_output_common` halves the time base (`pts_multiplier` 2, or
the unchanged time base with multiplier 1 when `av_reduce` is inexact) and
doubles the frame rate in `send_field` mode. The first frame is cloned as
`cur`; each output first field has pts `pts * pts_multiplier`; in
`send_field` the second field follows with pts `cur + next` (timestamp
doubling); at EOF `next` is cloned with pts `next * 2 - cur`; the output EOF
carries `guess_status_pts`. With `deint=interlaced` every progressive frame
passes through as a clone.

### First and last frames (`current_field`)

bwdif is the reader of `YADIFContext.current_field`, which the shared
converter tracks exactly as `yadif_common.c` sets it:

- The context is zeroed, so it starts at `YADIF_FIELD_END`, and
  `ff_yadif_filter_frame` sets it to `END` again when it clones the first
  frame as `cur`.
- `ff_yadif_request_frame` sets `YADIF_FIELD_BACK_END` before the EOF clone
  of `next` is filtered, and `return_frame` turns `BACK_END` into `END` when
  it allocates that frame's second field.
- bwdif's `filter()` uses `filter_intra` on every interpolated row while it
  is `END`, then resets it to `YADIF_FIELD_NORMAL`.

So the first frame's first field and, in `send_field`, the last frame's
second field are spatial-only (`FILTER_INTRA`). With a single input frame the
EOF `BACK_END` overwrites the first frame's `END` before it is filtered, so
its first field uses the normal filter and only its second field is intra. In
`send_frame` the last frame is filtered normally.

### Pixels

`filter()` handles every plane of the tight output, chroma planes at the
`AV_CEIL_RSHIFT` size. Rows where `(y ^ parity) & 1` is set are interpolated
by `filter_slice`, the others are copied from `cur`:

- While `current_field` is `END`: `filter_intra` with `prefs`/`mrefs` mirrored
  at the plane edges, `prefs3` = `3 * refs` when `y + 3 < h` else `-refs`, and
  `mrefs3` = `-3 * refs` when `y > 2` else `refs`.
- Rows `y < 4` and `y + 5 > h`: `filter_edge` with mirrored `prefs`/`mrefs`,
  `±2 * refs` and `spat` off on `y < 2` and `y + 3 > h`.
- Other rows: `filter_line` with `±refs` to `±4 * refs`.

The macros are ported as written: the `!diff` shortcut writes `d`;
`SPAT_CHECK` runs in `FILTER_LINE` always and in `FILTER_EDGE` when `spat`;
`FILTER_LINE` takes the high-frequency temporal branch when
`|c - e| > temporal_diff0`, else the spatial one; the result is clamped to
`d ± diff` and then to `[0, clip_max]`. All products fit in int32 at 16 bits,
and `>>` is the arithmetic shift of C.

`job_start` rounds slice starts down to multiples of four and the NEON
`filter_line3` handles three rows at once (line, copied row, line), so only
the grouping of rows changes: the output does not depend on
`-filter_threads` or on the assembly. The differential tests check both: most
rows pin Native to `-cpuflags 0 -filter_threads 1`, and a dedicated test runs
Native with its default aarch64 NEON functions and with four filter threads.

The formats declared are `vf_bwdif.c`'s `pix_fmts` in order, with the
native-endian `le` names (48 formats). The converter runs only the eight-bit
planar storages here: gray, yuv420p, yuv422p, yuv444p, yuva420p and gbrp, plus
the yuvj links. Every other negotiated format is refused by name before
output (`bwdif in pixel format <format> is not implemented`): gbrap (which
Native picks for argb, rgba, abgr and bgra input), yuv410p, yuv411p, yuv440p,
yuva422p, yuva444p and the 9- to 16-bit formats, which have no storage here.
The 16-bit row kernels are the same code over 16-bit samples, covered by the
unit tests only.

### Interlaced flags and memory

As for yadif: where Native reads the flags (`parity=auto`,
`deint=interlaced`), the top-field and interlaced flags the field filters set
are read, outputs clear the interlaced flag and keep `cur`'s top-field flag,
and a rate operator outside the field family between a flag setter and bwdif
is refused at plan time; declared rawvideo sources are progressive and `-top`
is refused. The
converter holds at most `prev`, `cur` and `next` plus the arriving frame,
accounted against the state budget, and checks each output against
`maxFrameBytes`.

## Not covered

- Decoded inputs on the media backend (H.264, MJPEG and every other decoder):
  refused as above. The differential test instead feeds Native-decoded H.264
  and MJPEG pictures to the timed backend as rawvideo and compares with Native
  running bwdif on its own decoder output.
- framemd5. The timed backend's muxer writes framecrc and rawvideo only; the
  per-frame CRCs and raw bytes are compared instead.
- Interlaced-flagged sources, the timeline, and closed captions (ccfifo).

## Tests

- `tests/unit/video-bwdif.test.ts`: the three row kernels against an
  independent restatement of the macros (plain division and `Math.min`/`max`
  clamps) at 8, 10 and 16 bits; whole planes of every eight-bit storage with
  unequal strides against a restated `filter_slice` with bounds-checked
  reads, for every `current_field`; refusals; option parsing and statuses;
  the clock; both size checks on every chroma layout; the registry entry; and
  the converter against a restated `yadif_common.c` with the `current_field`
  rules (every mode, parity and deint, 1 to 6 frames), including the intra
  fields' independence from `prev`/`next`, `activate(port, wanted)`, the
  interlaced refusal and the state budget.
- `tests/differential/video-bwdif.test.ts`: checked against the pinned
  Native binary on all six timed schedulers. Sources are testsrc, smptebars
  and a woven interlaced testsrc2 (fields from different instants) rendered
  as rawvideo yuv420p, gray, yuv422p, yuv444p, yuva420p, gbrp and rgb24 at
  16x12, 32x24, 13x9, 7x7 and 5x8, 10, 30000/1001 and 7/3 fps, with 0, 1, 2
  and 5 frames. It covers 704 rotating rows (32 chains × 11 time profiles ×
  2 sources, framecrc and rawvideo, `-vf` and `-filter_complex`) on the
  activation and pull schedulers and every fourth on the others, 1680
  scoped-spelling runs, 40 NEON and four-thread runs, 60 runs on
  Native-decoded H.264 (three corpus streams) and MJPEG (yuvj420p, yuvj422p,
  yuvj444p) pictures with and without `-cpuflags 0`, 12 syntax spellings, 16
  option errors, 12 size cases, refusals (timed options, media, `-top`, H.264
  and MJPEG on the media backend, `bwdif_cuda`/`bwdif_vulkan`) and format
  negotiation from the 14 executable rawvideo formats.
