# dblur video filter

`dblur` applies a directional blur: a Deriche-style recursive IIR filter whose coefficients are rotated by `angle` and scaled by `radius`. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_dblur.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-DBLUR`; the descriptor is `packages/avfilter/src/video-ops/dblur.ts`.

## Syntax

`dblur[=angle:radius:planes]`, or the named options `angle`, `radius` and `planes`, in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order: `angle`, `radius`, `planes`.

| Option | Type | Range | Default |
|---|---|---|---|
| `angle` | `AV_OPT_TYPE_FLOAT` | 0..360 | 45 |
| `radius` | `AV_OPT_TYPE_FLOAT` | 0..8192 | 5 |
| `planes` | `AV_OPT_TYPE_INT` | 0..15 | 15 |

`angle` and `radius` are `AV_OPT_TYPE_FLOAT`, parsed by `filterFloatOption`: the value is an AVExpr expression evaluated as a double with the constants `default` (the option default), `max`, `min`, `none` (0) and `all` (-1, native's `~0`). The **double** result is range-checked against `[min, max]` and only then narrowed to float32 (`Math.fround`). `planes` is `AV_OPT_TYPE_INT` through `filterIntegerOption`, which evaluates the same expression grammar and rounds half to even into range — `planes=1.5` yields 2, exactly as native.

## Kernel

`set_params` derives five float32 coefficients from `(angle, radius)` on every frame, rounding each C `float` operation to float32 (`Math.fround`); `cosf`/`sinf`/`sqrtf` map to `Math.*` of the float32 input. `R3 = mu*nu*r*r` selects the recursion direction: `R3 > 0` sweeps each column top-down then bottom-up starting at the left edge, otherwise right-to-left then left-to-right starting at the right edge. Each step is `f(y,x) = b0*f(y,x) + b1*f(neighbor) + g` with `g = q*f(y,x) + c*f(neighbor)`, all float32.

Per plane under the `planes` bitmask: samples load into a float32 buffer, `filter_horizontally` runs the recursion (native's name — it recurses along columns), and results store back through `av_clip_uint8(lrintf(v))` (round half to even, saturating). Masked-off planes are copied unchanged. `radius=0` collapses the coefficients to `b0=1, b1=q=c=0`, an exact identity.

## Formats

`formats()` is the native `pix_fmts` list in declared order (61 formats: planar YUV/YUVA with `yuvj` at every depth, GBRP/GBRAP at every depth, gray at every depth, plus the `*f32le` layouts; no packed formats). Frames run here only in the eight-bit layouts with frame storage: `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `gbrp`, `gray` (plus `yuvj420p`/`yuvj422p`/`yuvj444p` on linear chains). Chroma planes use the format's `log2_chroma` subsampling; the YUVA alpha plane is full-resolution like native's `planewidth[3] = w`.

Negotiation converts everything else as native does: rgb24/bgr24 and gbrp pick `gbrp` (lossless RGB), nv12/nv21 pick `yuv420p`, yuva420p stays. Native picks without frame storage here — `gbrap` (argb/rgba/abgr/bgra sources) — are refused at plan time by name before any output opens.

## Refused forms

- `enable=`: `Dblur timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and runtime commands (`AV_OPT_FLAG_RUNTIME_PARAM`, `ff_filter_process_command`).
- Runtime commands (`angle`, `radius`, `planes`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `dblur runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported dblur option`.
- Frames in a format outside the executable set, malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work and on every plane.

## Unsupported scope

- 9–16 bit formats, `*f32le` formats, `gbrap`/`yuva422p`/`yuva444p` picks and every non-stored negotiated format have no frame storage here; negotiations that pick them are refused by name.
- `enable=` timelines and runtime commands.
- Native's command-driven reconfiguration (`process_command`) is not implemented; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Determinism

Every C `float` operation is rounded to float32 (`Math.fround`) at the same points as native; `cosf`/`sinf`/`sqrtf` stand in as `Math.*` on the float32 input. No arithmetic profile involvement.

## Evidence

`tests/differential/video-dblur.test.ts` runs `.build/reference/ffmpeg` at test time on macOS arm64 against the pinned reference (sha256 `1b86106f…ab92`). Its inputs combine ramps and 0/255 extremes with LCG noise:

- linear: 144 byte-exact frame comparisons over 6 formats × 3 sizes × 8 option descriptions;
- CLI: 64 rawvideo/framecrc outputs over 8 sources including implicit conversions;
- graph: 32 two-branch `filter_complex` outputs;
- stream: 8 replay/multi-input outputs;
- timed: 24 actor/timed outputs over both schedulers;
- 6 pre-output rejections and 89 negotiation checks.

`tests/unit/video-dblur.test.ts` covers option parsing, the 61-format declaration, a float32 kernel cross-check on all six executable layouts, masked-plane copies, budget/storage/settings/cancellation refusals, and all-path planning with command refusal.
