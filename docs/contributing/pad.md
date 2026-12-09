# pad

`pad` places the input frame inside a larger output frame and fills the rest
with a colour. It is the usual letterbox/pillarbox step in commands such as
`-vf scale=W:H,pad=W2:H2:(ow-iw)/2:(oh-ih)/2` (Native
`libavfilter/vf_pad.c`). The descriptor is
`packages/avfilter/src/video-ops/pad.ts`. The geometry, colour and fill kernel
is `packages/avfilter/src/video-pad.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-PAD`.

`pad` is a video operator with the role `frame` and the `chainOnly` flag (see
[Video filter registry](video-filter-registry.md#descriptor-contract)). It is
flagged for the `actor` and `timed` paths. Its `timedGeometry` runs Native's
`config_input` during negotiation and stores the configured link in the step;
`frame` then pads each frame into one owned output frame. Nothing is
special-cased by the name `pad`.

## Syntax

Options follow Native's `pad_options` and `ff_filter_opt_parse`:

| Option | Aliases | Value | Default |
|---|---|---|---|
| `width` | `w` | expression | `iw` |
| `height` | `h` | expression | `ih` |
| `x` | | expression | `0` |
| `y` | | expression | `0` |
| `color` | | colour | `black` |
| `eval` | | `init` or `0` (signed zeros such as `-0` included) | `init` |
| `aspect` | | rational | `0` (off) |

- Positional values follow the shorthand order `width:height:x:y:color:eval:aspect`
  until the first `key=value`. A later value of the same option, under either
  alias, wins.
- Whitespace around keys and values and a trailing `:` are accepted as in Native
  (the scanner is the one `trim` and `atrim` use).
- Colours are the fillborders `av_parse_color` subset: `black`, `0xRRGGBB[AA]`,
  `#RRGGBB[AA]`, each with an optional `@0xHH` or decimal `@alpha`.
- `aspect` accepts `N/D` and integers, as `AV_OPT_TYPE_RATIONAL` reads them
  (`sscanf`, then the expression path for negative or zero-denominator pairs).

Native statuses and messages are kept, before any input or output opens:

| Case | Status | Message |
|---|---|---|
| Unknown option | 8 | `Error applying option '<name>' to filter 'pad': Option not found` |
| `eval` outside 0..1, negative or infinite `aspect` | 222 | `Error applying option '<name>' to filter 'pad': Result too large` |
| Malformed hex colour or alpha, `aspect=0/0`, an `aspect` name | 234 | `Error applying option '<name>' to filter 'pad': Invalid argument` |
| A positional value after the shorthand options | 234 | `No option name near '<rest>'` |

## Configuration

`configurePad` is `config_input` with `eval=init`, in Native's order:

1. `w` is evaluated (a parse failure is ignored), then `h` (a failure or NaN is
   `Error when evaluating the expression '<h>'`), then `w` again. `h=0` becomes
   `ih` and `w=0` becomes `iw`. `var_values` keep the unconverted doubles;
   `s->w` and `s->h` get C `(int)` conversions, pinned per numeric profile
   (arm64 saturates and maps NaN to 0, x86-64 gives `INT_MIN`).
2. With a non-zero `aspect`, `av_div_q(aspect, sar)` and `av_rescale` widen
   `h` or `w`. An unset link SAR (0/1, as for rawvideo input) gives 1/0 and an
   `INT64_MIN` width, so Native fails with the size error below; put
   `setsar=1` before `pad=aspect=...`.
3. `x` is evaluated, then `y`, then `x` again. A negative `x` or one that
   pushes the input past `w` becomes `(w - iw) / 2`; the same for `y`.
4. `ff_draw_round_to_sub` rounds `w`, `h`, `x`, `y` and the input size down to
   the chroma subsampling. `w < iw` or `h < ih` fails with
   `Padded dimensions cannot be smaller than input dimensions.`; an input area
   that no longer fits fails with
   `Input area X:Y:X2:Y2 not within the padded area 0:0:W:H or zero-sized`. Both
   exit 234 with an `invalid-arguments` diagnostic.

The variables are `in_w`/`iw`, `in_h`/`ih`, `out_w`/`ow`, `out_h`/`oh`, `x`,
`y`, `a`, `sar`, `dar`, `hsub` and `vsub`. Expressions use the shared avutil
evaluator; syntax is checked at parse time with the `linux-x64` profile and
evaluated with the run's profile.

## Frames

The colour is `ff_draw_color` in doubles: the SMPTE 170M matrix with MPEG range
for YUV links, full range for gray (the negotiated gray link is full range in
the pinned build), and the RGB components unchanged for packed RGB; alpha goes
to the alpha plane of yuva420p, rgba and bgra.

`padVideoFrame` follows the copying branch of `filter_frame`: top bar, bottom
bar, left border, the input copy, then the right border, with
`ff_fill_rectangle`'s chroma rounding. An odd input width under horizontal
subsampling therefore loses its last column to the right border, and an odd
height keeps its last row. The output frame is the only allocation; memory is
one owned output frame per input frame.

Native pads in place instead when the upstream filter allocated the frame
through pad's `get_video_buffer`, and then the bottom bar overwrites the last
row of an odd-height vertically subsampled input. The planner refuses that case
unless the frame reaches `pad` from the decoder only through forwarding nodes
(`null`, `setsar`, `setdar`, `setpts`, `trim`, `format`, the input `-ss`/`-t`
stage), using the `upstream` chain of the timed negotiation context.

## Pixel formats

`formats()` is `ff_draw_supported_pixel_formats(0)` of the pinned build: the 97
formats `ff_draw_init` accepts, in `AVPixelFormat` order, so the negotiators
pick what Native picks. Frames run only in the certified eight-bit layouts
`gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `nv12`, `rgb24`, `bgr24`,
`rgba` and `bgra`. Any other negotiated format (gbrp, nv21, argb, yuvj*, the
high bit depths) is refused at plan time with `pad pixel format <name> is not
implemented`.

## CLI

`createTimedVideoBackend` runs `pad` on declared rawvideo with `-vf` and simple
`-filter_complex` chains, on every scheduler. The output sample aspect ratio is
the input's; the pull-based schedulers now write the sink link's SAR into the
framecrc `#sar` header, as the scheduled ones already did.

Refused with `unsupported-filter` before any input or output opens:

- `eval=frame` (or `eval=1`) and other `eval` spellings;
- colour names other than `black`, `random`, bare hex and unparsable alpha;
- non-integer `aspect` values, quoting or escaping, generic options
  (`enable`, `threads`, ...);
- `w`/`h` expressions that read `x` or `y`, `x`/`y` expressions that read
  each other, and an `x` reading `x` or a `y` reading `y` (Native reads
  uninitialized values there and still succeeds);
- uncertified pixel formats and the in-place case above;
- graphs with several inputs, outputs, split or join filters on the timed
  backend (`pad in graphs with several inputs, outputs, split or join filters is
  not implemented`);
- every `pad` on `createMediaBackend` (linear, frame-graph and replay paths,
  rawvideo and PNG/BMP/PBM/QOI image pipes): `pad is implemented only on the
  timed video backend with declared rawvideo input`.

## Evidence

- `tests/unit/video-pad.test.ts`: option parsing, aliases, shorthand and
  last-wins with Native statuses and messages; 26 Native geometries (from the
  pinned build's verbose `w:h -> w:h x:y` line or its error) for odd sizes under
  4:2:0 and 4:2:2, centring, aspect and the size errors; the numeric profile;
  Native colour bytes; frame layout.
- `tests/differential/pad.test.ts`: twenty rawvideo sources (all ten certified
  formats at 8x6 and 7x5) x fourteen chains x six time profiles x framecrc and
  rawvideo: 3360 comparisons on the activation scheduler, 2880 on the timed
  executor, 840 on each of producer, read-frames, queued and scheduled; zero
  byte mismatches, and Native's configuration failures in the matrix match in
  status and message. Sixteen syntax spellings, twenty-two error rows and the
  refusals above.
- `tests/workers/pad-r2.test.ts`: 80 workerd runs over R2 input, R2 spool
  stores and R2 output match Native, an injected R2 publication fault rolls
  back and keeps the previous object, and the refusals create no object.
- `tests/integration/pad-r2.test.ts`: eight R2 runs on four layouts and the
  media backend refusal.
- `tests/unit/video-operator-registry.test.ts` runs the pad examples on the
  actor and timed paths and checks the rejection on the others, unmodified.
