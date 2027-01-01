# geq video filter

`geq` computes every output sample from an expression of its position, the frame and the input samples. It is ported from pinned FFmpeg 9.0.2 `libavfilter/vf_geq.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-GEQ`. The descriptor lives in `packages/avfilter/src/video-ops/geq.ts`. The expressions use the `libavutil/eval.c` port in `packages/avutil/src/expression`, which this filter extends with two tables (see [Evaluator extensions](#evaluator-extensions)).

## Syntax

`geq=lum_expr:cb_expr:cr_expr:alpha_expr:red_expr:green_expr:blue_expr:interpolation`. Each alias shares its field, so positional arguments fill the fields in that order.

| Option | Alias | Notes |
|---|---|---|
| `lum_expr` | `lum` | YCbCr mode: plane 0. |
| `cb_expr` | `cb` | Plane 1. Falls back to `cr_expr`, or to `lum_expr` when both chroma expressions are missing. |
| `cr_expr` | `cr` | Plane 2. Falls back the same way. |
| `alpha_expr` | `a` | Plane 3. Default `"0"`: init formats `(1<<bps)-1` before `config_props` has set `bps`, so Native writes alpha 0 (probed on yuva444p and gbrap). |
| `red_expr`, `green_expr`, `blue_expr` | `r`, `g`, `b` | RGB mode (no `lum_expr`): planes G, B, R. Defaults `g(X,Y)`, `b(X,Y)`, `r(X,Y)`. |
| `interpolation` | `i` | INT 0..1 with the constants `nearest`/`n` (0) and `bilinear`/`b` (1, the default). As an option name, `b` is `blue_expr`. |

Init errors come in Native's order: `A luminance or RGB expression is mandatory`, then `Either YCbCr or RGB but not both must be specified`, then `av_expr_parse` of the four plane expressions (EINVAL).

Variables: `X`, `Y`, `W`, `H` (plane size), `N` (the input link's `frame_count_out`), `SW`, `SH` (plane size over frame size), `T` (`pts * av_q2d(time_base)`, NaN without a pts). Two-argument functions, in `func2` order: `lum`/`cb`/`cr`/`alpha`/`p` and `lumsum`/`cbsum`/`crsum`/`alphasum`/`psum` in YCbCr mode, or `g`/`b`/`r`/`alpha`/`p` and `gsum`/`bsum`/`rsum`/`alphasum`/`psum` in RGB mode. `p` and `psum` read the plane being computed.

## Sampling

- `getpix`: both coordinates are clipped to `[0, w-1]` and `[0, h-1]` with `av_clipd` (the arm64 object code uses `fmaxnm`/`fminnm`, so NaN becomes 0), then truncated. Bilinear blends the four neighbours. The darwin-arm64 `vf_geq.o` contracts it to `fma(1-x, a, x*b)`, `fma(1-x, c, x*d)` and `fma(1-y, top, y*bottom)`. The linux-x64 profile rounds each operation. Nearest reads the truncated position. A plane past the format's (`data[plane]` NULL: `cb()` on gray, `alpha()` on yuv420p) reads 0.
- `getpix_integrate`: `lrint(av_clipd(x, -w, 2w))` (`frintx` + `fcvtzs`), the same for y, then the mirrored recursion of `getpix_integrate_internal` over the summed-area table. `calculate_sums` builds that table from double row prefix sums.

## Frame processing

For each plane of the format (`nb_components`), `geq_filter_frame` sets `W`/`H`/`SW`/`SH`, runs `calculate_sums` if the plane's expression uses a sum, then `slice_geq_filter` over `FFMIN(height, nb_threads)` jobs. `nb_threads` is `FFMIN(32, ff_filter_get_nb_threads)`, and rows are split with `ff_slice_pos`. Each job evaluates its own copy of the plane expression (`e[plane][jobnr]`). The store is `fcvtzs w` (saturating int32, NaN 0) then `strb`, so the low byte is kept. The x86_64 profile's `cvttsd2si` gives `0x80000000` instead.

Because each job has its own copy, the `st`/`ld` registers and the `random`/`randomi` generators restart in every slice. Native's output for stateful expressions therefore depends on the thread count. The port reproduces the job split from the run's filter thread profile (`VideoFrameOptions.filterThreads`, default 16), so each thread count matches Native at that same count (tests cover 1, 3 and 16). Stateless expressions are slice-independent.

## Paths

| Path | Behaviour |
|---|---|
| linear, graph, stream | `frame()` is stateless: fresh expressions for each frame. Expressions that vary across frames (`N`, `T`, `st`, `ld`, `random`, `randomi`) are refused at plan time (`... implemented on the actor and timed paths only`). |
| actor, timed | One instance per stream (`instance()`). Every slice job's expressions persist across frames. `N` counts the frames of the input link and `T` uses its time base. `timedGeometry` records the planner's numeric profile. |

Formats follow the mode's Native list. The eight-bit members with frame storage run: yuv444p, yuv422p, yuv420p, yuva420p and gray (YCbCr mode), and gbrp (RGB mode). Every other member of the two lists (9..16-bit, float, yuv411p, yuv410p, yuv440p, yuva444p, yuva422p, gbrap) is refused by the planners' generic negotiation refusal before any output opens. Native picks yuva444p for packed RGBA sources in YCbCr mode, and gbrap for every alpha source in RGB mode, so those sources are refused (`tests/differential/video-geq.test.ts` pins both negotiation maps).

## Refusals

- `enable=` (TIMELINE_GENERIC), the generic options, and runtime commands (`refusesCommands`).
- `time()` and `print()`.
- `sinh`, `cosh`, `tanh`, `atan`, `asin` and `acos`. These have no libsystem_m port here, and V8's results differ from the reference in the last bit on a few percent of arguments (measured through aevalsrc).
- The evaluator's own bounds (256 characters, 128 operations, 32 nesting levels).
- A plane expression that reads the sums of a plane whose table Native has not filled for the current frame. That is any plane other than itself, unless an earlier plane whose expression also uses a sum. Native dereferences a NULL table, or reads the previous frame's sums. The differential test shows Native crashing on both probed forms.

The name-based checks above, the stateful-call detection (`st`, `ld`, `random`, `randomi`) and the sum-plane detection (`lumsum` ... `psum`) run on the expression with its whitespace removed. `av_expr_parse` strips `av_isspace` characters before parsing, so `ran dom(1)` is `random(1)` and `lum sum(X,Y)` reads the luma sums (`expressionIdentifiers` in `expression-libm.ts`).

## Evaluator extensions

- `functions2` (`ExpressionOptions`): `av_expr_parse`'s `func2_names`/`funcs2`. Names are looked up after the built-ins and `functions1`. Exactly two arguments are required, evaluated first then second, and the result is multiplied by the sign.
- `libm` (`ExpressionOptions`): replacements for eval.c's `sin`, `cos`, `tan`, `exp` (also used by `gauss` and `squish`), `log`, `hypot` and `atan2`. They take precedence over V8 and `glibcLibm`. `packages/avfilter/src/expression-libm.ts` fills the table with the libsystem_m ports of `@edge-ffmpeg/swresample` for the darwin-arm64 profile. Non-finite trigonometric arguments give NaN. Arguments past the reproduced range (Payne-Hanek) fail; the port never returns a guessed value for them. The threshold is |x| >= 524288.617, for example `sin(X*1e6)` in geq or `aevalsrc=sin(440*2*PI*t)` after 189.64 s. The failure happens when the value is first evaluated, which can be after the output has opened; Native completes. An exact (correctly rounded) reduction followed by the same polynomials was tried. It still differed from the reference in the last bit on 0.03 to 0.17% of 500k probed arguments between 5.2e5 and 1e305, so it was not adopted.
- `pow` and `^` keep `Math.pow`. They agreed with the reference on every probed argument (about 440k aevalsrc samples over a range of bases and exponents).

## Verification

- `tests/differential/video-geq.test.ts`:
  - Linear matrix: 5 YCbCr formats × 4 sizes × 16 invariant expressions, plus gbrp RGB-mode cases and default-thread runs.
  - CLI rawvideo and framecrc, including implicit conversions.
  - `-filter_complex` graph branches.
  - Replay stream and the multi-input CLI.
  - Actors for frame-varying expressions at 1, 3 and 16 filter threads, with Native's `framemd5`.
  - The timed backend on both schedulers.
  - Refusals before output.
  - Both negotiation maps.
- `tests/unit/video-geq.test.ts`:
  - Option parsing.
  - The kernel against an independent per-sample restatement: exact BigInt FMA bilinear, a direct rectangle sum for the integrals, and both profiles.
  - Per-job state across frames.
  - Frame checks, planning and actors.
