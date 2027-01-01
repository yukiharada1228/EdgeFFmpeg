# curves video filter

`curves` remaps the red, green and blue components through per-component curves built from key points (with an optional master curve applied after each component curve), or from one of eleven presets. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_curves.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`); the point parser follows `av_strtod` in `libavutil/eval.c`. Provenance is in `packages/avfilter/NOTICE-CURVES`; the descriptor is `packages/avfilter/src/video-ops/curves.ts`.

## Syntax

`curves[=preset:master:red:green:blue:all:psfile:plot:interp]`, or the named options in any order. Positional arguments follow the `av_opt_next` order with aliases that share storage skipped (`m`, `r`, `g`, `b` only by name). If an option appears twice, the last value wins, and that includes an alias and its long name (`m`/`master`).

| Option | Type | Notes |
|---|---|---|
| `preset` | `AV_OPT_TYPE_INT` | `none`, `color_negative`, `cross_process`, `darker`, `increase_contrast`, `lighter`, `linear_contrast`, `medium_contrast`, `negative`, `strong_contrast`, `vintage` (0-10); expression-evaluated with the constants |
| `master`, `m` | `AV_OPT_TYPE_STRING` | Master key points, applied after the component curve |
| `red`/`r`, `green`/`g`, `blue`/`b` | `AV_OPT_TYPE_STRING` | Component key points |
| `all` | `AV_OPT_TYPE_STRING` | Key points for every component that was not set explicitly |
| `interp` | `AV_OPT_TYPE_INT` | `natural` (0, default) or `pchip` (1) |
| `psfile`, `plot` | `AV_OPT_TYPE_STRING` | Refused (no filesystem) |

`curves_init` runs in this order. First, `all` fills red, green and blue where they are unset. Next, the preset fills any component that is still unset. An explicit empty string such as `r=` counts as set and gives the identity curve, so `preset=vintage:r=` leaves red unchanged. The master curve is composed into red, green and blue whenever the master string is set, even when it is empty.

### Key points

`parse_points_str` runs once per component at the link depth (`scale = 2^depth - 1`). It repeatedly reads `x = av_strtod(...)`, skips exactly one character, reads `y = av_strtod(...)` and skips one more character. Any separator works: `0/0 1/1`, `0;0,1;1`. A failed conversion yields 0 and does not advance, so `abc` becomes the points (0,0),(0,0) and fails the spacing check. `av_strtod` handles all of the following:

- Text that starts with `0x` goes through `strtoul` as a hexadecimal integer.
- Everything else goes through `strtod`: decimal, signed hexadecimal float, `inf`, `nan(...)`.
- After a number it accepts a `dB` suffix (`10^(x/20)`), or an SI prefix (`500m`, `1Ki`; note that `E` is the 1e18 prefix), and then a `B` suffix.

Errors, with the native messages:

- `Invalid key point coordinates (x;y), x and y must be in the [0;1] range.`
- `Key point coordinates (...) and (...) are too close from each other or not strictly increasing on the x-axis`: raised when `(int)(x*scale)` does not strictly increase.

## Graph construction

Each graph is built in double precision, exactly as `interpolate()` / `interpolate_pchip()` do it. The result is stored through `CLIP`, which truncates to int (arm64 `fcvtzs`, saturating) and then applies `av_clip_uint8` or `av_clip_uintp2`. With no points the graph is the identity. With one point it is constant.

- **natural**: this is the natural cubic spline, solved with a tridiagonal system in the original `[0,1]` units. It works like this:
  - Positions left of the first point are padded with its value.
  - Each segment is evaluated at `xx = (x - x_start)/scale`, where `x_start = (int)(x_i*scale)`.
  - Positions right of the last point are padded with the last value, overwriting the last segment end.
- **pchip**: this is piecewise monotone cubic Hermite interpolation in scaled units. The derivatives come from Fritsch-Butland, with scipy's `_edge_case` at the ends. The `uint16_t` input index walks the intervals while `x < x_{i+1}`, and the ends are padded with the end values. Two points give a straight line.

### Floating-point contraction (reference build)

The reference build (Apple clang 21, arm64, `-O3`) contracts several expressions in `vf_curves.o`. We rebuilt the object file from the pinned source with the recorded flags plus `-g`; it is byte-identical to the reference. Its line table locates every contraction, and the port uses `fusedMultiplyAdd` at each site:

- The tridiagonal solve: `den = MD - BD*AD[i-1]`, `r[i] - BD*r[i-1]` and the back-substitution `r[i] - AD*r[i+1]` become `fmsub`.
- The spline polynomial becomes `fmadd(d*xx*xx, xx, fmadd(c*xx, xx, fmadd(b, xx, a)))`.
- Two-point pchip: `b = fi0 - xi0*m` becomes `fmsub`, and `i*m + b` becomes a vectorised `fmla`. The vector loop converts with `fcvtzs.2d` to int64 and keeps the low 32 bits.
- `pchip_edge_case`: the numerator becomes `fmadd(2*h0+h1, m0, -(h0*m1))`.
- `interp_cubic_hermite_half` is vectorised as `fmla(fmla(3*x2, -2*x3), f, d*(x3-x2))`.

A search of 1391 valid random point sets found 60 whose 8-bit graphs change if these operations are rounded separately. Native matched the fused model on all 60 and the unfused model on none. Several of these sets are in the differential tests.

## Formats

`formats()` is the native `pix_fmts` list in declared order (24 formats):

- packed `rgb24 bgr24 rgba bgra argb abgr`
- padded `0rgb 0bgr rgb0 bgr0`
- 16-bit packed `rgb48 bgr48 rgba64 bgra64`
- `gbrp gbrap` and the GBRP/GBRAP family at 9 to 16 bits

Frames run here only in the seven eight-bit layouts that have frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr` and `gbrp`. Packed layouts use the `ff_fill_rgba_map` byte offsets and copy alpha through. `gbrp` maps R to plane 2, G to plane 0 and B to plane 1. The 16-bit graph builder (`curvesLut`/`curvesGraphs` with `nbits = 16`) matches native `rgb48le` output exactly, but 16-bit frames have no storage here and are refused.

Negotiation matches native on every accepted source with zero refusals:

- YUV, gray, nv12 and nv21 convert to `rgb24`.
- `yuva420p` picks `argb`.
- `gbrp` keeps `gbrp`.
- The packed RGBA sources keep their own format.

## Refused forms

- `psfile=`: `Curves psfile loading is not implemented`. This includes an empty positional value, which native also rejects because it cannot read the file `''`.
- `plot=`: `Curves plot output is not implemented`.
- `enable=`: `Curves timeline expressions are not implemented`. Runtime commands (native `process_command` re-runs `curves_init`/`config_input`) are rejected by the activation actors with `curves runtime commands are not implemented`.
- An unknown option: `Unsupported curves option`. An out-of-range or malformed `preset` or `interp`: `Invalid curves preset/interp`.
- NaN key point coordinates are refused. Native passes them through its range check into undefined float-to-int conversions.
- Frames are refused with explicit errors for any of these:
  - a format outside the executable set
  - malformed planes or strides
  - a budget over `maxFrameBytes`
  - an invalid time base

  `AbortSignal` is checked per row.

## Unsupported scope

- 16-bit and 9-14-bit frame kernels. The graphs themselves are ported and verified.
- Photoshop `.acv` loading and gnuplot output.
- `enable=` timelines and runtime commands. Parameters are fixed at plan time.
- `dB` key points use `Math.pow(2, log2(10)*x/20)` for `exp2`.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The graphs are built once at plan time.

## Evidence

- `tests/unit/video-curves.test.ts`: covers `av_strtod` and key point parsing, `curves_init` option precedence, an independent matrix-form restatement of both interpolators at 8 and 16 bits, master composition, LUT application on every executable layout, and refusals.
- `tests/differential/video-curves.test.ts`: byte-exact comparisons with the pinned reference binary (`-filter_threads 1` where it applies). It includes:
  - every preset in natural and pchip, custom, master+per-channel, `all`, suffix and FMA-sensitive point lists on all seven layouts
  - full 0..255 ramps for every graph
  - 16-bit graphs through `rgb48le`
  - framemd5 on `testsrc` rgb24 fixtures
  - CLI linear, graph, stream and timed/actor paths in rawvideo and framecrc
  - refusals before output, and negotiation
- `tests/differential/video-negotiation.test.ts`: the transcribed `pix_fmts` list in the shared negotiation cases.
