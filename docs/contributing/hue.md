# hue video filter

`hue` rotates the chroma vector of every sample by an angle and scales it by a saturation factor, and can shift luma by a brightness offset. It is adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_hue.c`. Provenance is in `packages/avfilter/NOTICE-HUE`; the descriptor is in `packages/avfilter/src/video-ops/hue.ts`.

## Syntax

`hue[=h:s:H:b]`, or the named options in any order; later values override earlier ones. Positional arguments fill the options in declaration order (four slots: `h`, `s`, `H`, `b`). `enable=` must be named.

| Option | Type | Notes |
|---|---|---|
| `h` | `AV_OPT_TYPE_STRING` expression | Hue angle in degrees. Unset by default. |
| `s` | `AV_OPT_TYPE_STRING` expression | Saturation, default `"1"`. |
| `H` | `AV_OPT_TYPE_STRING` expression | Hue angle in radians. Unset by default. |
| `b` | `AV_OPT_TYPE_STRING` expression | Brightness, default `"0"`. |

`h` and `H` together fail with Native's message (`H and h options are incompatible and cannot be specified at the same time`, EINVAL). `init` parses the expressions in `b`, `s`, `h`, `H` order with the variables `n`, `pts`, `r`, `t`, `tb`; a parse failure is reported as `Error when evaluating the expression '...' for <option>` with EINVAL. Expressions beyond the evaluator's own bounds (256 characters, 128 operations, 32 nesting levels) are not av_expr_parse failures: Native accepts many of them (70 `1+1+...` terms run; from 126 terms `eval.c`'s `MAX_DEPTH` fails them with ENOMEM, and 120 nested parentheses fail with EINVAL), so the port refuses all of them with exit 1 instead of reporting Native's EINVAL. The same applies to an `enable=` expression. Unknown options fail with `Option not found` (AVERROR_OPTION_NOT_FOUND).

## Constant expressions only

Native evaluates every expression again on every frame. Only constant expressions are implemented: they are evaluated once at parse time, which gives the value every frame would get. These forms are refused before any output, after Native's own option errors:

- a reference to `n`, `pts`, `r`, `t` or `tb` (the expression compiles only with them as variables);
- the functions `st`, `ld`, `random`, `randomi`, `time`, `print`, `while`, `root` and `taylor`. They read state kept between evaluations, read the clock or log on every frame. `while`, `root` and `taylor` reach that state only through `st`/`ld` or their own index variable, but they are refused too, to be safe;
- an expression that compiles with the variables but not without them for another reason: the refusal reports the compile error and names a variable only when the text contains one;
- a value that differs between the darwin-arm64 and linux-x64 evaluator profiles. Both are evaluated with the glibc `log`/`hypot` ports, as `lut` does.

Identifiers inside numbers, such as the SI prefix in `1n` or hexadecimal digits, are not treated as variables.

## Fields

The C fields are `float`. filter_frame does the following, and the parser repeats it:

- `saturation = (float)eval(s)`. When `fabsf(saturation) > 10` it is clipped through `av_clip((int)saturation, -10, 10)`. That float-to-int conversion differs between builds outside the int range: arm64 `fcvtzs` saturates, x86 `cvttss2si` gives INT_MIN. So `|s| >= 2^31` (including infinities) is refused. Inside the range the result is ±10.
- `brightness = (float)eval(b)`. When `fabsf > 10` it is clipped with `av_clipf(brightness, -10, 10)`.
- NaN is never clipped, for either field.
- `h`: `hue_deg = (float)eval(h)`, then `hue = (float)(hue_deg * M_PI / 180)`: a double multiply, then a double divide (checked in `vf_hue.o`). `H`: `hue = (float)eval(H)`. With neither, `hue = 0`.

## Tables

- `compute_sin_and_cos`: `hue_sin = lrint(sin(hue) * (1 << 16) * saturation)`, and `hue_cos` the same with `cos`, computed in double with two separate products (`frintx` + `fcvtzs` in the reference object code). Ties round to even. The differential sweep includes saturations that land exactly on `k + 0.5` where the tie changes table entries, such as `s=32768.5/65536`, and Native confirms round-half-to-even. NaN converts to 0 on both builds.
- `create_chrominance_lut` is ported literally. For every `(u, v)` it computes `((c*(u-128)) - (s*(v-128)) + (1 << 15) + (128 << 16)) >> 16` and `((s*(u-128)) + (c*(v-128)) + ...) >> 16`, then applies `av_clip_uint8`. Every intermediate fits int32. The tables are indexed `lut[u][v]` exactly as `apply_lut` reads them.
- `create_luma_lut`: `av_clip_uint8(i + b * 25.5)`, with the double truncated to int. The reference build fuses this to `fmla` (fmadd). Since `b` is a float and `25.5` has 7 significant bits, `b * 25.5` is exact in double, so the fused and separate forms agree. NaN gives 0 on both builds.
- The luma table is applied only when `brightness` is non-zero in C terms: NaN counts as non-zero, `-0` does not. Otherwise luma is copied, as `av_image_copy_plane` does. Alpha is copied.
- Tables are cached per `(hue_sin, hue_cos, brightness)`. Native builds them on the first frame and keeps them while the values are unchanged, which for constant expressions means always.

`sin` and `cos` are V8's `Math.sin`/`Math.cos`, which may differ from the reference libm by one ulp. That can change a coefficient only when the product lies within an ulp of a `.5` tie. No such input appeared in the tests, and the risk is documented here rather than guarded.

## Formats

`formats()` is the native `pix_fmts` list in declared order (16 formats): `yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva444p yuva422p yuva420p`, then the seven 10-bit members. It has no `yuvj`, gray or GBRP member.

Frames run here in the eight-bit layouts with frame storage: `yuv444p`, `yuv422p`, `yuv420p` and `yuva420p`. Negotiation matches Native on every accepted source:

- packed RGB, `gray` and `gbrp` negotiate `yuv444p`;
- NV12/NV21 negotiate `yuv420p`;
- `yuvj` sources negotiate their limited-range sibling;
- packed RGB with alpha negotiates `yuva444p`, which has no frame storage and is refused by name before any output on every path.

The 10-bit members (`apply_lut10`) and the other eight-bit members without storage (`yuv411p`, `yuv410p`, `yuv440p`, `yuva422p`) are refused the same way when negotiated. Slices do not apply: `vf_hue.c` has no slice threading.

## Timeline

Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`. `enable=` runs on the activation scheduler (`actor`) and on the producer scheduler of the timed backend, through `parseTimed` and `actorFrame`. A disabled frame passes through unchanged.

The scoped paths (linear, graph, stream) refuse `enable=` with `Hue timeline expressions are only implemented on the activation (actor and producer) schedulers`. The pull scheduler refuses inline dynamic expressions. Both refusals happen before any output.

## Refused forms

- Runtime commands (`h`, `H`, `s`, `b`, `enable`; Native's `process_command` replaces an expression): `refusesCommands` makes the activation actors reject them with `hue runtime commands are not implemented`.
- Time-varying expressions, expressions beyond the evaluator's bounds and out-of-int-range saturation, as described above.
- The generic `threads`, `thread_type` and `extra_hw_frames` options, which Native accepts.
- Malformed planes or strides, budgets over `maxFrameBytes`, invalid settings and invalid time bases fail explicitly. The `AbortSignal` is checked per row.

## Unsupported scope

- Per-frame expressions (`n`, `pts`, `r`, `t`, `tb`) and runtime commands.
- The 10-bit tables (`lut_l16`, `lut_u10`, `lut_v10`), and the eight-bit members without frame storage.
- `enable=` on the scoped paths and on the pull scheduler.
- `framemd5` output for video. The media backend writes `rawvideo`, `image2pipe` and `framecrc` for video, so the differential tests compare Native's `framemd5` hashes with the MD5 of the frames EdgeFFmpeg produces.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. `actorFrame` adds the timeline on the actor path.

## Evidence

- `tests/unit/video-hue.test.ts` covers:
  - option parsing: units, float32 fields, clipping, NaN, Native's errors with their statuses, refusals and the timeline;
  - `compute_sin_and_cos`, including ties to even, and both tables;
  - the frame path against an independent per-sample restatement without tables, on every executable format, six sizes and eighteen option sets, plus a full 256x256 `(u, v)` sweep;
  - refusals: formats, budgets, storage, settings and cancellation;
  - planning on every planner, actor command refusals and an actor `enable=` timeline.
- `tests/differential/video-hue.test.ts` is byte-exact with the pinned reference on:
  - the linear and graph planners: 4 formats x 7 sizes (1x1, 2x3, 3x1, 1x5, 17x9, 64x33, 33x70) x 30 filters, including `s=0`, negative and multi-turn hues, `H`, clipping and NaN;
  - a 256x256 `yuv444p` frame covering every chroma table entry and luma value, for 87 settings;
  - per-frame MD5 against Native `framemd5` on `yuv420p` and `yuv444p`;
  - the rawvideo/framecrc CLI on linear, graph, stream (multi-input), activation, producer and pull;
  - `enable=` timelines on the activation and producer schedulers;
  - replayed stream branches;
  - BMP/QOI image pipes and PNG (the pinned PNG decoder plus the main reference);
  - refusals before any output on every path, and negotiation.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
- Run on macOS arm64 against the pinned reference only. There is no Linux, workerd/R2 or production Cloudflare evidence for this filter.
