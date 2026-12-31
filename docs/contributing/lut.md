# lut, lutyuv and lutrgb video filters

`lut`, `lutyuv` and `lutrgb` compute a per-component lookup table from an expression and apply it to every sample. They are adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_lut.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-LUT`; the three descriptors are in `packages/avfilter/src/video-ops/lut.ts`. `negate` (`vf_negate.c`) is a separate operator and is not affected.

## Syntax

`lut[=c0:c1:c2:c3:y:u:v:r:g:b:a]`, or named options in any order; `lutyuv` and `lutrgb` take the same options.

| Option | Field | Default |
|---|---|---|
| `c0`, `y`, `r` | `comp_expr_str[0]` | `clipval` |
| `c1`, `u`, `g` | `comp_expr_str[1]` | `clipval` |
| `c2`, `v`, `b` | `comp_expr_str[2]` | `clipval` |
| `c3`, `a` | `comp_expr_str[3]` | `clipval` |

All options are `AV_OPT_TYPE_STRING`; later values overwrite earlier ones. `ff_filter_opt_parse` skips an option only when it shares the previous option's offset, and no two neighbours in the table do, so all eleven names are shorthand slots: `lut=1:2:3:4:200` sets `c0..c3` and then `y`, which overwrites `c0` (Native outputs 200 for every luma sample). A twelfth positional value fails with `No option name near '...'` (234); an unknown name fails with `Error applying option 'X' to filter 'lut': Option not found` (8).

The field index is the expression's *colour*: on YUV and gray links colour = plane; on RGB links colour 0/1/2/3 is R/G/B/A and the table is stored at `rgba_map[colour]` (packed byte offset, or for `gbrp` the plane G=0, B=1, R=2).

## Tables (config_props)

At configuration — plan time here, on every path — each colour `0..nb_components-1` is processed in order:

1. Parse the expression with the shared `av_expr` port: constants `w`, `h`, `val`, `maxval`, `minval`, `negval`, `clipval` and the unary `funcs1` `gammaval` and `gammaval709`. As in `av_expr_parse`, `funcs1` are looked up after every built-in name, so the `clip` entry of `funcs1` is unreachable: `clip(val)` is the three-argument built-in and fails to parse.
2. Evaluate it for `val = 0..65535` in order (Native always fills the 16-bit table): `clipval = av_clip(val,min,max)`, `negval = av_clip(min+max-val,min,max)`. A NaN result at any `val`, also above 255, is an error. Expression state (`st`/`ld`, `random`) persists across these evaluations and restarts for the next colour.
3. Store `av_clip((int)res, 0, 255)` for the entries an eight-bit sample can read (`val <= 255`).

Bounds are 16/235 for Y, 16/240 for U and V and 0/255 for alpha on the YUV formats of `config_props`' switch, and 0/255 on every other format (gray, RGB — and the legacy yuvj formats, which the switch does not list).

`gammaval(g) = pow((clipval-minval)/(maxval-minval), g)*(maxval-minval)+minval` and `gammaval709(g)` (4.5·level below 0.018, else `1.099*pow(level,1/g)-0.099`, rescaled the same way). The reference build contracts the multiply-adds to `fmadd` (`vf_lut.o`: one `fmadd` in `compute_gammaval`, two in `compute_gammaval709`); the port uses `fusedMultiplyAdd` at those sites. `vf_lut.c` emits no warning for values outside the range: they are clipped silently.

### Platform profile and libm

The shared `av_expr` port is evaluated with the run's numeric profile: `x86_64` arithmetic selects `linux-x64`, every other arithmetic the `darwin-arm64` profile of the pinned reference; the timed/actor planners pass their own `numericProfile` (stamped on the step by `timedGeometry`). The linear and graph planners do not give `geometry` the profile, so both tables are built there (refusals and Native errors on either surface before output) and `frame` uses the run's one. The profile decides out-of-range double-to-int conversions inside the expression: `st`/`ld`/`random` indices and the `bitand`/`bitor`/`gcd` operands. On the reference (arm64 `fcvtzs`, saturating) `st(1e10,77);ld(9)` is 77 and `bitor(1e19,0)/1e17+100` is 192; x86-64 `cvttsd2si` would give variable 0 and `INT64_MIN`.

`log`, `hypot` and the `dB` suffix use the glibc ports on both profiles (`glibcLibm`): at one-ulp resolution (`((X)*2^k) mod 256` on a gray ramp) they, `sqrt`, `pow` and the gamma helpers match the reference on every entry, while V8's `Math.log`/`Math.hypot` do not.

**Known limit.** `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `sinh`, `cosh`, `tanh` and `exp` (so also `squish` and `gauss`) use V8's `Math` functions, which differ from darwin libm by one ulp on some inputs (`sin(val/40)` at val 96, 99, 110; `cos(val)` at 6, 20, 57, 131, 183, 227; `tan`, the hyperbolic and inverse functions and `exp` at more). A table entry differs from Native only when that ulp crosses the truncation boundary of `(int)res`; ordinary expressions such as `sin(val/40)*127+128` match byte-exactly, but parity is not guaranteed for every trig/exp expression. The differential suite pins the listed entries so a change in either direction is noticed.

The frame kernel is `lut_planar_8bits` (each present plane through `lut[plane]`, chroma at `AV_CEIL_RSHIFT` sizes) or `lut_packed_8bits` (step 3 or 4, byte `k` through `lut[k]`). Tables are cached per step and configured link (format and size); output frames are owned tight planes.

## Errors

| Case | Message | Status |
|---|---|---|
| Parse failure of colour K | `Error when parsing the expression 'S' for the component C and color K.` | 234 |
| NaN at val V | `Error when evaluating the expression 'S' for the value V for the component C.` | 234 |

`C` is `rgba_map[K]` on RGB links. Native prints `comp_expr_str[C]` in the parse message (not the colour's own expression), so `lutrgb=r=foo:g=bar` on `bgra` reports `'clipval' for the component 2 and color 0`; the port reproduces this. A colour's evaluation precedes the next colour's parse, and `c3` is never parsed on three-component formats. The timed backend (actor, activation, timed) reports Native's status and message with the `invalid-arguments` code; the media backend (linear, graph, stream) fails with Native's message and its own nonzero status. No output is opened.

## Formats

`formats()` is the Native list in declared order: `lutyuv` YUV_FORMATS (33, yuvj included), `lutrgb` RGB_FORMATS (18), `lut` RGB, then YUV, then GRAY (57). Frames run in the eight-bit formats with frame storage:

- `lut`: `yuv420p yuv422p yuv444p yuva420p gray rgb24 bgr24 rgba bgra argb abgr gbrp`
- `lutyuv`: `yuv420p yuv422p yuv444p yuva420p`
- `lutrgb`: `rgb24 bgr24 rgba bgra argb abgr gbrp`

Any other negotiated format is refused by the shared negotiation (`negotiates X, which is not implemented`): for example `lutyuv` on gray picks `yuvj444p` and on packed RGBA picks `yuva444p`, both refused; `lutrgb` converts YUV sources to `rgb24` (`yuva420p` to `argb`) like Native.

## Refused forms

- Legacy yuvj links (linear chains from a yuvj source; the linear planner passes the negotiated name as `negotiatedFormat`): `lut on the legacy yuvj420p format (full-range table bounds) is not implemented`.
- `enable=`: `lut timeline (enable) is not implemented`; `threads`, `thread_type`, `extra_hw_frames`; `/option` file values; quotes or backslashes left after the graph parser's quoting level. Native's own option errors win over these refusals.
- Runtime commands (`refusesCommands`): Native's `process_command` re-runs `config_props`.
- A result of 2^31 or more, or `+inf`, for a used entry (`val <= 255`): `(int)res` is `INT_MIN` (clipped to 0) with x86-64 `cvttsd2si` and `INT_MAX` (255) with arm64 `fcvtzs`. `-inf` and results down to -2^31 agree on both and are accepted. (This final conversion happens in `vf_lut.c`, outside the expression evaluator, so it is refused rather than profiled.)
- `while`, `taylor` and `root` (each table runs 65536 evaluations), expressions longer than 256 characters and expressions over the evaluator's operation or nesting bounds; an evaluation over the evaluator's per-evaluation budget is refused too.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function; the tables are computed by `geometry` before any output opens.

## Evidence

- `tests/unit/video-lut.test.ts` — an independent restatement of the tables (closed-form negval, scaled, w/h, gammaval and gammaval709 with `fusedMultiplyAdd`) on every executable format and stride, option parsing and statuses, `config_props` quirks, the `funcs1` lookup order, refusals, storage and budget checks.
- `tests/differential/video-lut.test.ts` — byte-exact against the pinned reference: 11 `lut`, 6 `lutyuv` and 6 `lutrgb` expression sets on every executable format at three sizes through the linear, frame-graph and replay APIs; rawvideo and framecrc CLI rows on linear, graph, stream, actor, activation and timed (including conversions); `filter_complex` branches and multi-input graphs; BMP and QOI inputs and outputs with the reference binary and PNG inputs and outputs with the PNG filter oracle (which builds `lut` only, so `lutrgb` is compared with `lut` on RGB links, where both configure identically); 20 Native error rows on six paths; refusals; negotiation of 14 sources for each filter.
- `tests/integration/lut-r2.test.ts` — 72 workerd runs with R2 input, R2 timed spool stores and R2 output, a publication-fault rollback, and refusal and Native-error rows that open no output.
- `tests/differential/video-lut.test.ts` also checks six out-of-range int-conversion rows (`st`/`ld`, `bitor`/`bitand`, `gcd`, `random`) on the three APIs and six CLI paths with the reference profile, and the one-ulp libm probe above.
- `tests/differential/video-negotiation.test.ts` — the three transcribed lists in the shared negotiation cases.
