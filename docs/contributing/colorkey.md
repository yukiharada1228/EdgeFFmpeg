# colorkey and colorhold video filters

`colorkey` turns pixels close to a key color transparent, and `colorhold` turns every pixel except those close to the key color gray. Both come from pinned FFmpeg 9.0.2 `libavfilter/vf_colorkey.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). The `color` option uses a full port of `av_parse_color` from `libavutil/parseutils.c`. Provenance is in `packages/avfilter/NOTICE-COLORKEY` and `packages/avfilter/NOTICE-COLORS`. Both descriptors live in `packages/avfilter/src/video-ops/colorkey.ts`, and the color name table is in `packages/avfilter/src/video-ops/color-table.ts`.

## Syntax

`colorkey[=color:similarity:blend]` and `colorhold[=color:similarity:blend]`. Named options can appear in any order. Positional arguments fill the three options in declaration order.

| Option | Type | Notes |
|---|---|---|
| `color` | `AV_OPT_TYPE_COLOR` | Key color, default `black`. Parsed by `av_parse_color`. |
| `similarity` | `AV_OPT_TYPE_FLOAT` | Range `[0.00001,1]`, default `0.01`. Evaluated as an expression and stored as float32. |
| `blend` | `AV_OPT_TYPE_FLOAT` | Range `[0,1]`, default `0`. Evaluated as an expression and stored as float32. |

Each FLOAT option can use the `default`, `min`, `max`, `none` and `all` constants, the same as native's option evaluator.

### Color parsing

The parser follows `av_parse_color` step by step:

- A `#` or `0x` prefix (lowercase `x` only) forces hex. Without a prefix, a string made only of hex digits is also read as hex. The hex part goes through `strtoul` base 16, which accepts a sign (so `#-10000` is `ff0000`), and is narrowed to `unsigned int`. It must be exactly 6 or 8 characters long and fully consumed.
- Any other string is looked up case-insensitively in the 140-entry color name table. `-10000` without a prefix is not a name, so it fails with `cannot find color`, as it does in native.
- An `@` suffix sets alpha. `@0x..` is read with `strtoul` and must be at most 255. Anything else, including `0X..`, is read with `strtod` as a value in `[0,1]` and scaled by 255, then truncated. `strtod` accepts hex floats such as `@0X0.8p0` (127). `@0X80` fails because it is 128, which is outside `[0,1]`. `@nan` gives alpha 0, the same as native.
- `random` and `bikeshed` are refused with `Colorkey random colors are not implemented`. Native uses `av_get_random_seed` for these, so no byte-exact output exists.

The alpha only matters to the filters through the parsed RGB; the kernels ignore the key alpha.

## Kernel

`do_colorkey_pixel` runs in binary64: `diff = sqrt((dr² + dg² + db²) / (255·255·3))`. The result `t` depends on `blend`:

- If `blend` is above 0, `iblend = 1.f/blend` is computed in float32. When `iblend < 10000`, `t = (int)(av_clipd((diff − similarity)·iblend, 0, 1)·255)`.
- Otherwise `t` is a hard threshold: `diff > similarity ? 255 : 0`. Here `similarity` is the float32 value widened to double.

What each filter does with `t`:

- `colorkey` writes `t` into the alpha byte and leaves the RGB bytes unchanged.
- `colorhold` leaves alpha unchanged. When `t > 0`, each channel `c` becomes `(a·t + c·(255 − t) + 127) >> 8`, where `a = (r + g + b) / 3` in int.

With 8-bit input, `scale` is exactly 1.0 and every intermediate value is exact. Fused multiply-add on arm64 therefore cannot change the result. The kernel is computed per pixel, so native's slice threading does not affect the output either.

## Formats

`formats()` returns native's `pix_fmts` list in declared order: `argb rgba abgr bgra rgba64le bgra64le`. Frames run only in the four eight-bit packed layouts, which use `ff_fill_rgba_map` byte offsets. The 16-bit `rgba64le`/`bgra64le` kernels are not ported and are refused when the graph is planned.

Negotiation matches native for all 17 accepted sources, with no refusals. YUV, gray, NV, `rgb24`, `bgr24`, `gbrp` and `yuva420p` sources convert to `argb`. Packed RGBA sources keep their own format.

## Refused forms

- `enable=` fails with `Colorkey timeline expressions are not implemented` (or `Colorhold ...`). `refusesCommands` makes the activation actors reject every runtime command with `colorkey runtime commands are not implemented`.
- Any other option fails with `Unsupported colorkey option` (or `colorhold`). Malformed colors, alpha suffixes, out-of-range values and too many positional arguments fail before any output is opened.
- Frames in a non-executable format, malformed planes or strides, settings that are out of range, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked once per row.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed` are all supported, using the stateless `frame` function.

## Evidence

- `tests/unit/video-colorkey.test.ts` covers `av_parse_color` forms checked against Native, option parsing, and an independent naive restatement of both kernels on every executable layout. It also covers refusals and planning on every path.
- `tests/differential/video-colorkey.test.ts` compares output byte for byte with the pinned reference binary on all five paths, through CLI rawvideo and framecrc, filter_complex graphs, replay execution and the timed backend. It also covers invalid-option parity and negotiation.
- `tests/differential/video-negotiation.test.ts` checks the transcribed `pix_fmts` list in the shared negotiation cases.
