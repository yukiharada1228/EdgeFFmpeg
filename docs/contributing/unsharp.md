# unsharp video filter

`unsharp` follows pinned `libavfilter/vf_unsharp.c` at 946fcce. It is a stateless
`frame` operator on all five video paths (linear, graph, stream, actor, timed):
the descriptor is `packages/avfilter/src/video-ops/unsharp.ts` (one import line and
one array line in `video-ops/registry.ts`) and the kernel is
`packages/avfilter/src/video-unsharp.ts`. Provenance is in
`packages/avfilter/NOTICE-UNSHARP`.

## Options

`unsharp[=lx[:ly[:la[:cx[:cy[:ca[:ax[:ay[:aa]]]]]]]]]`, or the named keys
`luma_msize_x`/`lx`, `luma_msize_y`/`ly`, `luma_amount`/`la`, `chroma_msize_x`/`cx`,
`chroma_msize_y`/`cy`, `chroma_amount`/`ca`, `alpha_msize_x`/`ax`,
`alpha_msize_y`/`ay` and `alpha_amount`/`aa`. Positional values follow the long
names in `unsharp_options` order and stop at the first `key=`; a later value wins
whatever its spelling. Defaults: sizes 5, `la` 1, `ca` 0, `aa` 0.

Each value goes through `set_string_number`: `av_expr_parse_and_eval` with the
`default`, `max`, `min`, `none` and `all` constants (the shared expression
evaluator, so `2*2+1`, `1dB`, `0x10` and `max` work), then `write_number`'s double
range check. Sizes are `AV_OPT_TYPE_INT` in 3..23 stored with `llrint` (half to
even, so `lx=3.5` is 4); amounts are `AV_OPT_TYPE_FLOAT` in -2..5 stored with
`Math.fround`. `init` then runs `set_filter_param` for luma, chroma and alpha:

```
amount    = (int)(fround(a) * 65536.0)     // truncation: la=1e-5 and la=-0.00001 give 0 (a copy)
steps     = msize >> 1
scalebits = (steps_x + steps_y) * 2        // > 25 fails, so 24 (lx=ly=13, or 23x3) is the limit
halfscale = 1 << (scalebits - 1)
```

Native statuses and messages (Native evidence in `tests/differential/video-unsharp.test.ts`):

| Input | Status | Message |
|---|---|---|
| unknown key (`foo=1`) | 8 | `Error applying option 'foo' to filter 'unsharp': Option not found` |
| out of range (`la=6`, `lx=2`, `lx=24`, `la=inf`, `lx=-inf`, `la=1/0`) | 222 | `... Result too large` |
| empty value, `nan`, `0/0`, an undefined name | 234 | `... Invalid argument` |
| `lx=23:ly=23` | 234 | `luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25` (also chroma and alpha) |
| a tenth positional value, a positional value after a key | 234 | `No option name near '<rest>'` |
| an even size (`lx=4`, `lx=3.5`, `cy=6`) | 234 | `Invalid even size for luma matrix size 4x5` (config_input, luma then chroma) |

The timed backend reports these with Native's status and the `invalid-arguments`
diagnostic; the media backend (linear `-vf`, graph and stream) fails with its own
status and the same message. Every one is raised before any output opens.

## Kernel

`unsharp_slice_8` is ported literally as one slice (job 0 of 1): two uint32
accumulator chains, `sr` along the row (2 * steps_x registers) and `sc` across rows
(2 * steps_y rows of width + 2 * steps_x), which form the binomial
(2 * steps_x + 1) x (2 * steps_y + 1) window whose weights add up to
`1 << scalebits`. Columns left of 0 read `src2[0]`, columns from width on read
`src2[width - 1]`, rows above the top read row 0 and rows below the bottom reuse the
last row (`src2` keeps it). Each sample is

```
res = src + (int32)(((int64)(src - ((tmp1 + halfscale) >> scalebits)) * amount) >> 16)
dst = av_clip_uint8(res)
```

The blurred value is 0..255, so the product is below 2^27 in magnitude and
`Math.imul` with an arithmetic shift is the exact int64 product and shift
(`unsharpSample`, checked against BigInt in `tests/unit/video-unsharp.test.ts`).
A plane whose amount is 0 is copied. Y uses the luma parameters, U and V the chroma
parameters at `AV_CEIL_RSHIFT` sizes, and A the alpha parameters.

Native runs `min(nb_threads, plane_h)` slices with
`nb_threads = min(filter threads, h / (4 * luma steps_y))`. Every slice warms its
accumulators over the steps_y rows above it, so the result does not depend on the
slice count: `-filter_threads 1` and `4` (and `-filter_complex_threads 1` and `4`)
give identical Native bytes, which one slice here matches.

## Formats

`formats()` is the Native `pix_fmts` list in declared order (38 formats, YUVA
first), so the shared negotiators pick what Native picks. Frames run in
`yuv420p`, `yuv422p`, `yuv444p` and `yuva420p`, and in the legacy
`yuvj420p`/`yuvj422p`/`yuvj444p` sources of linear chains, which share that
storage. Auto-conversion follows Native: nv12/nv21 to yuv420p and
rgb24/bgr24/gbrp to yuv444p run; gray negotiates yuvj444p and packed RGB with
alpha negotiates yuva444p, which have no frame storage here, so they are refused
by the shared negotiation (`Video filter unsharp input negotiates yuva444p, which
is not implemented`) before output. Any other negotiated pick (yuv410p/411p/440p,
yuvj from a non-yuvj source, yuva422p/444p, depths above 8) is refused the same
way, and `validate` refuses an executable format outside the certified four.

## Refusals (before any output opens)

- Inputs shorter than `4 * (ly / 2)` rows: Native's `nb_threads` is 0, no slice
  runs and the output frame is the unwritten pool buffer (zeros from
  `av_buffer_allocz` on a fresh pool, but whatever a downstream in-place filter
  left there on reuse). Example: 3x3 frames, or the default 5x5 below 8 rows.
- A nonzero alpha amount (after truncation) on a format with alpha: Native's
  `config_input` never allocates `alpha.sc`/`alpha.sr`, so Native dereferences
  NULL. `aa` 0 copies the alpha plane, and `aa` on a format without alpha is
  ignored, as in Native.
- `enable=` (the filter has `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`, which is
  not reproduced here), and the generic `threads`, `thread_type` and
  `extra_hw_frames` options. These are refused only after the options Native
  would fail on (including `config_input`'s even luma/chroma size check, which
  depends only on the options), so a Native error keeps its status.
- Runtime commands (`refusesCommands`: vf_unsharp has no `process_command`, and
  `enable` commands would need the timeline).
- Quoted or escaped values and `/option` file values.

## Memory

`unsharpVideoFrame` allocates the output frame and one workspace: `sc` (2 *
steps_y rows of width + 2 * steps_x uint32, reused across planes) and `sr` (62
uint32). `unsharpStateBytes` is the Native `config_input` allocation (luma and
chroma parameters); the frame and that workspace are each bounded by
`maxFrameBytes`, input plane storage too, and the `AbortSignal` is checked before
the frame and on every row. Planners count the output frame as for every frame
operator; nothing is retained between frames.

## Evidence

- `tests/differential/video-unsharp.test.ts`: linear, frame-graph and replay APIs
  against pinned Native rawvideo over yuv420p/422p/444p and yuva420p, sizes 8x6,
  7x5, 3x3, 9x4, 7x12, 16x24 and 5x26, gradient/noise/flat patterns, 0, 1 and 4
  frames and ten option sets (564 byte-exact, 276 short-input refusals); rawvideo
  and framecrc CLI output on linear, graph, stream, actor (producer), activation and
  timed (pull) (1008 byte-exact, 432 refusals); filter threads 1 and 4; hflip,
  vflip, scale and pad chains (180); 23 option-error rows on six paths; refusal
  rows on six paths; actor command refusals; the per-source negotiation (93
  checks).
- `tests/unit/video-unsharp.test.ts`: option parsing, `set_filter_param`, the
  int64 step against BigInt, the accumulator port against a direct-form binomial
  reference, workspace and frame bounds, the abort signal and owned tight planes.
- `tests/integration/unsharp-r2.test.ts`: 72 workerd runs with R2 input, R2 timed
  spool stores and R2 output on four schedulers, a publication-fault rollback, and
  refusals and Native errors that open no output.

Not compared: image (PNG, BMP, QOI, PBM) and H.264/MP4 inputs. The pinned
auxiliary PNG filter oracle predates unsharp and its recipe is not rebuilt, so
`tests/unit/png-filter-reference.test.ts` lists unsharp as registered after the
oracle. Evidence comes from macOS arm64 against the pinned reference only.
