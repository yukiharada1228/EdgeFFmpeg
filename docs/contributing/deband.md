# deband video filter

`deband` removes banding by replacing pixels that are close to the average of four pseudo-randomly offset neighbours. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_deband.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`, MIT license). Provenance is in `packages/avfilter/NOTICE-DEBAND`; the descriptor is `packages/avfilter/src/video-ops/deband.ts`.

## Syntax

`deband[=1thr:2thr:3thr:4thr:range:direction:blur:coupling]`, or named options in any order (aliases `r`, `d`, `b`, `c`).

| Option | Type | Notes |
|---|---|---|
| `1thr` ... `4thr` | `AV_OPT_TYPE_FLOAT` | Per-plane threshold `[0.00003, 0.5]`, default `0.02`, stored as float. `thr[p] = (int)(((1 << depth) - 1) * threshold[p])` in float32. A component the format lacks has depth 0. |
| `range`/`r` | `AV_OPT_TYPE_INT` | `[INT_MIN, INT_MAX]`, default 16. A negative value is a fixed distance `-range`. |
| `direction`/`d` | `AV_OPT_TYPE_FLOAT` | `[-2*PI, 2*PI]`, default `2*PI`. A negative value is a fixed angle `-direction`. |
| `blur`/`b` | `AV_OPT_TYPE_BOOL` | Default 1: compare with the average of the four references. 0: every reference must be within the threshold. |
| `coupling`/`c` | `AV_OPT_TYPE_BOOL` | Default 0. 1: a pixel is replaced only when every plane passes, and the format list becomes `cpix_fmts`. |

## Kernel

`config_input` builds per-pixel offset tables over the luma grid. It computes `r = frac(sinf(x*12.9898f + y*78.233f) * 43758.545f)`, `dir = r*direction` (or `-direction`), `dist = (int)(r*range)` (or `-range`), `x_pos = cosf(dir)*dist` and `y_pos = sinf(dir)*dist`. `deband_8_c` reads, for every plane sample, the references at `(x +- x_pos, y +- y_pos)` clipped to the plane. The offset indices use the luma grid position `y*planewidth[0] + x` for chroma planes too. The sample is replaced by the integer average `(ref0+ref1+ref2+ref3)/4` when it passes. `deband_8_coupling_c` applies one decision to all planes of a pixel.

On the darwin-arm64 reference build (`vf_deband.o`) `y*78.233f` is computed first and `x*12.9898f` is fused into it (`fmadd`). `sinf` is libsystem_m's (not correctly rounded), and `cosf(dir)`/`sinf(dir)` come from one `__sincosf_stret` call. `dist` stays a truncated float (`frintz`), `-range` is read through an unsigned conversion (so `INT_MIN` is 2^31), and the offsets and thresholds convert with `fcvtzs`. All of these are reproduced with the libsystem_m ports in `src/showspectrum-libm.ts`. The tables depend only on the link size and the options, and are built once per step and size.

## Formats

`formats(step)` is Native's `pix_fmts` (49 formats: gray and planar YUV/YUVA/GBR(A)P at 8 to 16 bits, with the yuvj members and no `yuv4xxp10`) or, with `coupling=1`, `cpix_fmts` (18 equal-size formats). Frames run in the eight-bit members with frame storage: `gray`, `yuv444p`, `yuv422p`, `yuv420p`, `yuvj444p`, `yuvj422p`, `yuvj420p`, `yuva420p` and `gbrp` (with coupling: `yuv444p`, `yuvj444p`, `gbrp`). The 16-bit kernels are not ported and their formats are refused at plan time.

Negotiation matches Native on every accepted source. Without coupling, `rgb24`/`bgr24` become `gbrp` and nv12/nv21 become `yuv420p`. The packed RGBA sources become `gbrap` and are refused by name. With coupling, the YUV sources become `yuv444p`/`yuvj444p`. `gray` (to `yuvj444p`), `yuva420p` (to `yuva444p`) and the packed RGBA sources are refused by name.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Refused forms

- `enable=`, generic options and runtime commands (Native's `process_command` re-runs `config_input`).
- Formats outside the eight-bit layouts, and `coupling=1` frames outside `cpix_fmts`.
- Option errors keep Native's messages: `Result too large`, `Invalid argument`, `Option not found`.

## Evidence

- `tests/unit/video-deband.test.ts`: option parsing, an independent restatement of the offset tables and both kernels on every executable layout, the `INT_MIN` range table, and refusals.
- `tests/differential/video-deband.test.ts`: byte-exact comparisons with the pinned reference on the linear plan (raw fixtures, coupling, testsrc fixtures up to 1280x720), the media CLI, filter_complex graphs, replay streams, the activation actors with framemd5, and the timed backend on both schedulers. It also covers option failures and refusals before output, and negotiation with and without coupling.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
