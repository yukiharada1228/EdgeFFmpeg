# fade

`fade` fades video in from black or out to black over a number of frames or a
duration, as in `-vf fade=in:0:25` or `-vf fade=t=out:st=4:d=1` (Native
`libavfilter/vf_fade.c`). The descriptor is
`packages/avfilter/src/video-ops/fade.ts`. The fade state and the kernels are
in `packages/avfilter/src/video-fade.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-FADE`.

`fade` is a video operator with the role `frame` and the `chainOnly` and
`refusesCommands` flags (see
[Video filter registry](video-filter-registry.md#descriptor-contract)). It is
flagged for the `actor` and `timed` paths only. It uses the descriptor member
`instance(step, timeBase)`: both executors build one fade state per instance,
configured with the negotiated input link time base, and call its
`frame(frame, options)` for every consumed frame. Nothing is special-cased by
the name `fade`.

## Syntax

Options follow Native's `fade_options` and `ff_filter_opt_parse`:

| Option | Aliases | Value | Default |
|---|---|---|---|
| `type` | `t` | `in`, `out`, or the integers 0 and 1 | `in` |
| `start_frame` | `s` | integer, 0 to INT_MAX | `0` |
| `nb_frames` | `n` | integer, 1 to INT_MAX | `25` |
| `alpha` | | boolean | `0` |
| `start_time` | `st` | duration (`av_parse_time`) | `0` |
| `duration` | `d` | duration (`av_parse_time`) | `0` |
| `color` | `c` | colour | `black` |

- Positional values follow the shorthand order
  `type:start_frame:nb_frames:alpha:start_time:duration:color` until the first
  `key=value`. A later value of the same option, under either alias, wins.
- Whitespace around keys and values and a trailing `:` are accepted as in
  Native (the scanner is the one `trim`, `atrim` and `pad` use).
- Integer options accept decimal literals (signs and leading zeros included),
  the `type` constants `in` and `out`, and `set_string_number`'s fallback
  words `default`, `max`, `min`, `none` (0) and `all` (-1). Other names,
  including JavaScript object keys such as `constructor` or `__proto__` and
  `nan`, are `EINVAL`. `inf` and `infinity` in any case, with an optional
  `av_strtod` dB/SI/`B` postfix (`infk`, `INFdB`, `infKiB`), are infinite and
  fail the range check with `ERANGE`.
- `alpha` follows `set_string_bool`: `true`, `y`, `yes`, `enable`, `enabled`,
  `on` and their negatives in any case, an empty value (0) and integer
  literals; anything else, `auto` and values outside 0..1 are `EINVAL`.
- Durations use the `av_parse_time` port shared with `trim` and `afade`
  (`0.2`, `200ms`, `00:00:01.5`, ...).

Native statuses and messages are kept, before any input or output opens:

| Case | Status | Message |
|---|---|---|
| Unknown option | 8 | `Error applying option '<name>' to filter 'fade': Option not found` |
| `nb_frames` below 1, negative `start_frame`, `type` outside 0..1, `all`, negative or overflowing durations | 222 | `Error applying option '<name>' to filter 'fade': Result too large` |
| Unknown names (`type=foo`), empty integers, bad booleans, bad durations, malformed hex colours or alpha | 234 | `Error applying option '<name>' to filter 'fade': Invalid argument` |
| A positional value after a keyed one or after the shorthand options | 234 | `No option name near '<rest>'` |

## Configuration and state

`init` and `config_input` are ported as written:

- `fade_per_frame = (1 << 16) / nb_frames`, computed before a nonzero
  `duration` sets `nb_frames` to 0.
- `start_time_pts` and `duration_pts` are `av_rescale_q(x, AV_TIME_BASE_Q,
  link time base)` (the bigint `av_rescale_rnd` of `trim`), each only when the
  option is nonzero, stored as `uint64_t`. A duration that rounds to 0 ticks
  makes the fade use the frame path with `nb_frames` 0, as in Native.
- `black_level` is 16 on the eight-bit studio-level formats (`yuv420p`,
  `yuv422p`, `yuv444p`) when alpha is off, otherwise 0 (`yuva420p` is not in
  `studio_level_pix_fmts`); `black_level_scaled = (black_level << 16) + 32768`.
- `alpha` is kept only when the negotiated format has alpha.

Each instance keeps `fade_state` (waiting, fading, done), `frame_count_out` of
its own input link (the number of frames it consumed before the current one)
and the latched start frame and start time: 32 bytes, whatever the stream
length. `filter_frame` is followed literally:

- waiting: the factor is 0; the fade starts when `pts >= start_time_pts`
  (compared as `uint64_t`, so a negative pts starts it) and
  `frame_count_out >= start_frame`. A frame start with a time fade latches
  `start_time_pts` to the pts; a time start with a frame fade latches
  `start_frame` to the frame count;
- fading by frames: `(frame_count_out - start_frame) * fade_per_frame`, done
  after `start_frame + nb_frames` (an int sum the pinned build does not wrap,
  so `n=2147483647` with a latched start never ends);
- fading by time: `(pts - start_time_pts) * 65535 / duration_pts` in unsigned
  64-bit arithmetic, truncated to int, done after
  `start_time_pts + duration_pts`;
- done: 65535. Then `av_clip_uint16`, and `65535 - factor` for a fade out.

A factor of 65535 skips every kernel: the frame passes unchanged, without a
copy.

## Frames

Below 65535 the frame is copied once (`AVFILTERPAD_FLAG_NEEDS_WRITABLE`) and
the black-fade kernels run in integer arithmetic:

- `alpha=1` on a format with alpha: only `filter_slice_alpha`, on the `A` plane
  of `yuva420p` or the alpha byte of packed `argb`, `abgr`, `rgba` and `bgra`
  (`rgba_map[A]`, step 4).
- Otherwise `filter_slice_luma`, `((p - black_level) * factor +
  black_level_scaled) >> 16` in `unsigned int`, on the Y plane, on every byte
  of a packed RGB row (`width * bpp`, the alpha byte included, as Native does)
  or on all three `gbrp` planes; then, for YUV, `filter_slice_chroma`,
  `((p - 128) * factor + 8421367) >> 16`, on U and V with the
  `AV_CEIL_RSHIFT` chroma sizes.

Slice threading does not change the bytes: every row is independent.

## Pixel formats

`formats()` is `query_formats` for a black fade: `pix_fmts` (48 formats) with
alpha off and `pix_fmts_alpha` (19 formats) with alpha on, so the negotiators
pick what Native picks (gray input becomes an executable RGB or YUV layout;
`gbrp`, `rgb24` and `bgr24` with `alpha=1` become `argb`). Frames run in
`yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `rgb24`, `bgr24`, `argb`, `abgr`,
`rgba`, `bgra` and `gbrp`. Any other negotiated format (depths above 8,
`yuv411p`, `yuv410p`, `yuv440p`, `yuvj*`, `gbrap`, `yuva422p`, `yuva444p`) is
refused during negotiation with `fade pixel format <name> is not implemented`,
before the generic negotiation error and before any output opens.

## CLI

`createTimedVideoBackend` runs `fade` on declared rawvideo with `-vf` and simple
`-filter_complex` chains, on every scheduler, with the existing `-ss`, `-t` and
`-frames:v` handling.

Refused with `unsupported-filter` (exit 1) before any input or output opens:

- colours other than black (`filter_slice_rgb` and the coloured YUV fill need
  `av_parse_color` names and the RGB-to-YUV path): `Only black fade colors are
  implemented`. `black`, `0x000000`, `#000000ff`, `black@1` and similar are the
  black fade;
- integer expressions other than literals (`n=1.5`, `t=in+1`, `s=PI`),
  quoting or escaping, generic options (`enable`, `threads`, `thread_type`,
  `extra_hw_frames`) and therefore timeline editing; runtime commands on the
  actor command API;
- negotiated formats outside the executable set, as above;
- graphs with several inputs, outputs, split or join filters on the timed
  backend (`fade in graphs with several inputs, outputs, split or join filters
  is not implemented`): `frame_count_out` is proven per instance on single
  chains only;
- every `fade` on `createMediaBackend` (linear, frame-graph and replay paths,
  rawvideo and image pipes): `fade is implemented only on the timed video
  backend with declared rawvideo input`.

## Evidence

- `tests/unit/video-fade.test.ts`: option parsing with Native statuses,
  `fade_per_frame` and the rescaled start and duration, the state machine
  (frame and time fades, the mixed latches, fade out, negative pts, duration
  rounding to 0, the unwrapped start + count sum), the kernels and the
  descriptor contract.
- `tests/differential/fade.test.ts`: twelve rawvideo sources (`gray` and every
  executable format at 8x6/25 fps and 7x5/7 fps, 40 frames) x sixteen chains
  (`fade=in:0:10`, `fade=out:5:8`, `fade=t=in:s=3:n=1`, `fade=st=0.2:d=0.4`,
  `fade=out:st=1:d=0.5`, `fade=in:st=0.5:n=5`, `fade=in:s=2:d=0.3`,
  `fade=in:alpha=1:n=6`, starts beyond the stream end, start time and
  duration rounding to 0, `n=2147483647` after a time start, fade after
  `trim`, `setpts` and `pad`, fade before `hflip`, chained fades) x five time
  profiles (none, input `-ss`, output `-ss`/`-t`, input `-t`, `-frames:v`),
  alternating framecrc and rawvideo and `-vf` and `-filter_complex`: 1890
  comparisons on the activation and pull schedulers and 473 on each of
  producer, read-frames, queued and scheduled; `alpha=1` on `yuv422p` and
  `yuv444p` (Native negotiates `yuva422p`/`yuva444p`) are the only refusals.
  The time fades and mixed modes on a 1/90000 link time base, 21 syntax
  spellings, 27 Native option errors and the refusals above.
- `tests/integration/fade-r2.test.ts`: 54 workerd runs over R2 input, R2 spool
  stores and R2 output match Native, an injected R2 publication fault rolls
  back and keeps the previous object, and refusals and option errors create no
  object.
- `tests/unit/video-operator-registry.test.ts` runs the fade examples on the
  actor and timed paths and checks the rejection on the linear, graph and
  stream paths.
