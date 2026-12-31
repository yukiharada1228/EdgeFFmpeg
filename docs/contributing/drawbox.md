# drawbox and drawgrid video filters

`drawbox` draws a rectangle outline (or a filled box) and `drawgrid` draws a grid of lines on every frame. Both are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_drawbox.c`. Provenance is in `packages/avfilter/NOTICE-DRAWBOX`; the two descriptors are in `packages/avfilter/src/video-ops/drawbox.ts`. They run on all five video paths (linear, graph, stream, actor, timed).

## Syntax

`drawbox[=x:y:width:height:color:thickness:replace:box_source]` and `drawgrid[=x:y:width:height:color:thickness:replace]`, or the named options in any order; later values override earlier ones. The shorthand order skips aliases, as `process_options` does for options that share an offset. A ninth positional value fails with Native's `No option name near '...'` (EINVAL). `enable=` must be named.

| Option | Type | Default | Notes |
|---|---|---|---|
| `x`, `y` | `AV_OPT_TYPE_STRING` expression | `"0"` | Box corner, or grid offset. |
| `width`/`w`, `height`/`h` | `AV_OPT_TYPE_STRING` expression | `"0"` | Box size, or grid cell size. A value `<= 0` becomes the input width/height. |
| `color`/`c` | `AV_OPT_TYPE_STRING` | `"black"` | `invert`, or anything `av_parse_color` accepts: the 140 names, `0xRRGGBB[AA]`, `#RRGGBB[AA]`, bare hex, `@alpha` (0x hex or 0..1). |
| `thickness`/`t` | `AV_OPT_TYPE_STRING` expression | drawbox `"3"`, drawgrid `"1"` | `t=fill` is `INT_MAX`: a filled box, or a grid that covers everything. |
| `replace` | `AV_OPT_TYPE_BOOL` | `0` | Writes the colour and its alpha instead of blending, on formats with alpha only. |
| `box_source` | `AV_OPT_TYPE_STRING` | unset | drawbox only. See below. |

Native's own errors keep their messages and statuses:

- an unknown option, including `box_source` on drawgrid: `Error applying option '...' to filter '...': Option not found` (AVERROR_OPTION_NOT_FOUND, exit 8);
- a malformed `replace`: `... Invalid argument` (EINVAL);
- `init`: a `box_source` other than `side_data_detection_bboxes` fails with `Error box source: ...`, then the colour is parsed. `av_parse_color` failures print `Cannot find color '...'`, `Invalid 0xRRGGBB[AA] color string: '...'` or `Invalid alpha value specifier '...' in '...'` (EINVAL). `invert@0.5` is not `invert` (the check is `strcmp`) and fails as an unknown colour.

## config_input

The expressions are evaluated when the input link is configured, with the variables `dar`, `hsub`, `vsub`, `in_h`/`ih`, `in_w`/`iw`, `sar`, `x`, `y`, `h`, `w`, `t` and `fill`, in that `var_names` order. `x`, `y`, `w`, `h` and `t` start as NaN. Native runs `NUM_EXPR_EVALS + 1` = 6 rounds. Each round evaluates `x`, `y`, `w`, `h`, `t` in order with `av_expr_parse_and_eval`, which parses afresh each time, and stores the double result in its variable and the truncated value in the int field. So an expression can read the others, and references resolve over the rounds. `fill` (`VAR_MAX`) is `iw` for `x`, `ih` for `y`, `iw - x` and `ih - y` (int fields, wrapping 32-bit subtraction) for `w` and `h`, and `INT_MAX` for `t`. A parse failure or a NaN result in the last round fails with `Error when evaluating the expression '...'.` (EINVAL), in x, y, w, h, t order. In earlier rounds such a result is simply NaN. Afterwards `w = w > 0 ? w : iw` and `h = h > 0 ? h : ih`. The port reproduces this literally and caches the result per link.

- `sar` is `av_q2d(sample_aspect_ratio)`, or 1 when its numerator is 0. `dar = (double)iw / ih * sar`. `hsub`/`vsub` are the format's chroma shifts (0 on packed RGB).
- Every expression is evaluated with the darwin-arm64 and linux-x64 evaluator profiles (glibc `log`/`hypot` ports). The configuration is refused if they disagree.
- `st`/`ld` work: each evaluation starts from zeroed registers, as a fresh `AVExpr` does in Native. `time`, `random`, `randomi`, `gauss` and `print` are refused, as are expressions beyond the evaluator's own bounds (256 characters, 128 operations, 32 nesting levels).
- C's double-to-int conversion is platform dependent outside the int range and for NaN: arm64 `fcvtzs` saturates and gives 0 for NaN, while x86 gives INT_MIN. A last-round value outside the int range is refused. So is an earlier-round `x` (`y`) that is NaN or out of range when `w` (`h`) reads `fill`, since `iw - x` then depends on the conversion. In-range values are truncated exactly.
- The scoped paths (linear, graph, stream) carry no reliable link sample aspect ratio, so an expression of `sar` or `dar` on a non-square aspect is refused there. The timed planner configures the link with its aspect (`timedGeometry`), so `setsar=3/2,drawbox=w=sar*4` matches Native on the activation schedulers. setsar itself is not implemented on the pull scheduler.

## Drawing

The frame is copied (the pad is `AVFILTERPAD_FLAG_NEEDS_WRITABLE`) and then drawn as Native does:

- drawbox calls `draw_region(left = max(x, 0), top = max(y, 0), right = min(x + w, width), down = min(y + h, height))` with `pixel_belongs_to_box`. drawgrid covers the whole frame with `pixel_belongs_to_grid`.
- The reference object code computes membership in wrapping 32-bit arithmetic. For the box: `y - y0 < t || y0 + h - 1 - y < t || x - x0 < t || x0 + w - 1 - x < t`. For the grid: offsets `x - x0`, `y - y0`, a truncating remainder (`sdiv` + `msub`) and `+ w`/`+ h` when negative. The port uses `|0` at the same points, so boxes and grids whose sums wrap (for example `x=2147483000:w=2147483000`) match Native.
- Planar YUV(A) (`draw_region`): luma at `x`, chroma at `(x >> hsub, y >> vsub)`, alpha at `x`. Chroma is written once per covered luma sample, so with blending a 4:2:0 chroma sample is blended up to four times in sequence, exactly as Native does.
- Packed RGB (`draw_region_rgb_packed`): channels through `ff_fill_rgba_map` (`rgb24` 0,1,2; `bgr24` 2,1,0; `rgba` 0,1,2,3; `bgra` 2,1,0,3; `argb` 1,2,3,0; `abgr` 3,2,1,0) at `x * step`.
- `replace` applies only when the format has alpha (`yuva420p`, `rgba`, `bgra`, `argb`, `abgr`). It writes Y, U, V, A (or R, G, B, A). On other formats it falls through to the blend.
- `invert` inverts luma only on YUV, and R, G, B on packed RGB, with or without `replace`. The alpha byte is never touched.
- The colour on YUV is `RGB_TO_Y_CCIR`, `RGB_TO_U_CCIR(..., 0)`, `RGB_TO_V_CCIR(..., 0)` of the parsed RGB, whatever the range of the format (Native on 1x1 yuv444p: black 108080, white eb8080, red 515af0, lime 903622, blue 29f06e).

### Blend arithmetic

- Planar: `double alpha = A / 255.0` and `(1 - alpha) * row + alpha * color`. `vf_drawbox.o` computes `fmul d3 = alpha * color` and then `fmadd d2 = (1 - alpha) * row + d3`, which is one rounding of the fused sum. The result is truncated (`fcvtzs`) and stored as uint8. The port builds a 256-entry table per (alpha, colour) channel with `fusedMultiplyAdd(..., 53)` from `@edge-ffmpeg/swresample`. The unit test checks it against an independent exact-rational restatement, and shows that the unfused sum differs on some entries.
- Packed: `float alpha = (float)A / 255.f` and `fmadd s = (1.f - alpha) * row + (alpha * color)` in single precision. All operands are floats, so the exact sum spans at most 41 bits and is exact in double. One `Math.fround` then gives fmaddf's single rounding.
- With `A = 255` the blend writes the colour exactly, and with `A = 0` it leaves the sample. Without `replace`, the alpha plane or byte is untouched.

## Formats

`formats()` is the native `pix_fmts` list in declared order (23): `yuv444p yuv422p yuv420p yuv411p yuv410p yuvj444p yuvj422p yuvj420p yuv440p yuvj440p yuva420p yuva422p yuva444p rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0`.

Frames run in the members with frame storage here: `yuv444p`, `yuv422p`, `yuv420p`, `yuva420p` and the six packed RGB(A) layouts. Legacy `yuvj` sources keep their JPEG-range names on linear chains, the only path they exist on, and are stored as the planar sibling. Negotiation matches Native on every accepted source:

- packed RGB(A) keeps its layout;
- `gray` and `gbrp` negotiate `rgb24`;
- NV12/NV21 negotiate `yuv420p`;
- the yuvj sources negotiate themselves.

`yuv411p`, `yuv410p`, `yuv440p`, `yuva422p`, `yuva444p` and the padded `0rgb`/`0bgr`/`rgb0`/`bgr0` have no frame storage here (or no executable layout), so they are refused by name before output when negotiated. `vf_drawbox.c` has no slice threading.

## Timeline, commands and box_source

`enable=` (TIMELINE_GENERIC) runs on the activation and producer schedulers (`parseTimed` + `actorFrame`; a disabled frame passes through unchanged). The linear, graph and stream paths and the pull scheduler refuse it before output.

Runtime commands are refused (`refusesCommands`). Native's `process_command` re-runs `init` and `config_input`, which is not modelled.

`box_source=side_data_detection_bboxes` is refused. Frames here carry no detection side data, and Native's per-frame behaviour with it is not modelled. `threads`, `thread_type` and `extra_hw_frames` are refused too.

## Tests

- `tests/unit/video-drawbox.test.ts`: option parsing and statuses, config_input rounds, the colour conversion, both blend tables against independent restatements, frames against an independent per-sample restatement that counts chroma coverage, rejection of malformed storage and settings, planning on every path, refused commands, and `enable=` on the actors.
- `tests/differential/video-drawbox.test.ts`, against the pinned reference at test time:
  - a linear/graph matrix of 10 formats x 7 sizes x 35 option sets, with odd offsets, boxes clipped at every edge, wrapping sums, t=fill and negative thickness, every colour form, replace/invert, and expressions over every variable and `fill`;
  - every sample value under every alpha byte for three colours on yuv444p, yuv420p, yuva420p, rgb24 and bgra;
  - per-frame MD5 against native framemd5;
  - rawvideo and framecrc through the -vf, -filter_complex, multi-input (stream) and activation/producer/pull CLIs;
  - sar/dar after setsar on the activation schedulers;
  - timelines, replayed branches, and BMP/QOI/PNG pipes;
  - native failures and refusals before any output is opened;
  - negotiation.
- `tests/differential/video-negotiation.test.ts` carries both operator lists.

All of this was run on macOS arm64 only. There is no Linux, workerd or production Cloudflare evidence for these filters.
