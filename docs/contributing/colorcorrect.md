# colorcorrect video filter

`colorcorrect` adjusts the white balance of shadows and highlights by shifting the chroma planes along luma, optionally estimating the shift from the frame itself. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorcorrect.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORCORRECT`; the descriptor is `packages/avfilter/src/video-ops/colorcorrect.ts`.

## Syntax

`colorcorrect[=rl:bl:rh:bh:saturation:analyze]`, or the named options in any order. Positional arguments fill the options in declaration order (six slots).

| Option | Type | Notes |
|---|---|---|
| `rl`, `bl` | `AV_OPT_TYPE_FLOAT` | Red and blue shadow spots, `[-1,1]`, default `0` |
| `rh`, `bh` | `AV_OPT_TYPE_FLOAT` | Red and blue highlight spots, `[-1,1]`, default `0` |
| `saturation` | `AV_OPT_TYPE_FLOAT` | `[-3,3]`, default `1` |
| `analyze` | `AV_OPT_TYPE_INT` | `manual` (0, default), `average` (1), `minmax` (2), `median` (3); integer expressions with those constants, rounded like `opt.c` |

## Kernel

With `analyze` other than `manual`, each frame first estimates the spots from its chroma planes and overwrites `bl/rl/bh/rh` with the negated estimates:

- `average` (`average_slice8`): per slice job, `imax*sum/(float)(rows*width) - 0.5f` for U and V (int sums, no contraction); the estimate is both shadow and highlight.
- `minmax` (`minmax_slice8`): per slice job, `imax*min - 0.5f` and `imax*max - 0.5f` (contracted to `fmadd`).
- `median` (`median_8`): one job; the first histogram bin whose running count reaches `width*height/2` (int division, so a 1×1 chroma plane always yields bin 0), `imax*bin - 0.5f`.

The per-job results are summed in float32 from `0.f` and divided by the job count, as `filter_frame` does. Then `colorcorrect_slice8` rewrites both chroma planes from the co-sited luma sample `Y[y*chroma_h][x*chroma_w]`: `y = Y*imax`, `u = U*imax - .5f`, `nu = saturation*(u + y*(bh-bl) + bl)`, stored as `av_clip_uint8((nu + 0.5f)*255)` (likewise V with `rl/rh`). Luma and alpha pass unchanged. On the reference build the `u`/`v` offsets and `u + y*bd` are `fmadd` sites (verified in `vf_colorcorrect.o`), modelled with `fma32`.

### Slice profile

Native runs the `average` and `minmax` analysis over `min(chroma height, filter threads)` slice jobs and averages the per-job estimates, so the output depends on the thread count (`median` and `manual` do not). This port runs the same number of jobs from the captured `filterThreads` profile: the default is the reviewed 16-job profile, and `-filter_threads` (linear `-vf` chains) or `-filter_complex_threads` (complex graphs) set it on the CLI. The timed backend has no thread option and always uses 16. Native's automatic choice (`av_cpu_count()`) is not detected, so only explicit Native thread counts are reproduced; every differential comparison pins the count on both sides.

## Formats

`formats()` is the native `pix_fmts` list in declared order (41 formats): planar YUV with `yuvj` and YUVA at 8–16 bits. Frames run only in `yuv420p`, `yuv422p`, `yuv444p` and `yuva420p` (and the `yuvj420p/422p/444p` sources through their shared storage). Negotiation from the accepted sources: `nv12`/`nv21` become `yuv420p`, `rgb24`/`bgr24`/`gbrp` become `yuv444p`, the planar YUV and `yuvj` sources keep their format; `gray` (native picks `yuvj444p`) and the four packed RGBA sources (native picks `yuva444p`) are refused by name before any output is opened.

## Refused forms

- `enable=`: `Colorcorrect timeline expressions are not implemented`; runtime commands are refused by the actors with `colorcorrect runtime commands are not implemented`.
- Any other option: `Unsupported colorcorrect option`; invalid values (including unknown `analyze` names) fail like native before output.
- Frames outside the executable set, malformed storage, budgets, an invalid thread profile and invalid time bases fail explicitly; `AbortSignal` is checked per row.

## Unsupported scope

- The 16-bit kernels and the `yuv440p`, `yuv411p`, `yuva422p`, `yuva444p` layouts are not ported.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function (the analysis is recomputed for every frame, as native does).

## Evidence

- `tests/unit/video-colorcorrect.test.ts` — option parsing, an independent restatement of every analyze mode over slice profiles 1/2/5/16 using the exact integer FMA, refusals and actor commands.
- `tests/differential/video-colorcorrect.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths with explicit thread counts, a check that native's `average`/`minmax` output changes with the thread count exactly as the port's does, invalid options before output, and negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list.
