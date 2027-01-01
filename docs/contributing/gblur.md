# gblur video filter

`gblur` is the recursive (IIR) Gaussian blur of `libavfilter/vf_gblur.c`. It is adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `vf_gblur.c`, `vf_gblur_init.h` and `gblur.h`, which are BSD-2-Clause (Pascal Getreuer, Paul B Mahol). Provenance and the full notice are in `packages/avfilter/NOTICE-GBLUR`. The descriptor is in `packages/avfilter/src/video-ops/gblur.ts`. It reuses the frame checks and the float32 fused multiply-add of `convolution-edges.ts`.

## Syntax

`gblur[=sigma:steps:planes:sigmaV]`, or the named options in any order. Later values override earlier ones. Positional arguments fill the options in declaration order.

| Option | Type | Notes |
|---|---|---|
| `sigma` | `AV_OPT_TYPE_FLOAT` | `[0,1024]`, default `0.5`. The double is range-checked, then stored as float32. |
| `steps` | `AV_OPT_TYPE_INT` | `[1,6]`, default `1`. Rounded like `llrint` after the range check. |
| `planes` | `AV_OPT_TYPE_INT` | Bit mask `[0,15]`, default `15`. Planes with a clear bit are copied. |
| `sigmaV` | `AV_OPT_TYPE_FLOAT` | `[-1,1024]`, default `-1`. A negative value means `sigma` (`config_input`). |

The expression constants `default`, `min`, `max`, `none` and `all` work as in `av_opt_set`.

## Computation

`set_params` runs per frame for the horizontal (`sigma`) and vertical (`sigmaV`) pass. `lambda = (sigma*sigma)/(2.0*steps)` squares in float32 and divides in binary64. `dnu = (1 + 2λ − sqrt(1 + 4λ)) / (2λ)`. Then `postscale = pow(dnu/λ, steps)`, `boundaryscale = 1/(1 − dnu)` and `nu = dnu`. Each result is stored as float32. A value that is not `isnormal` falls back to 1, 1 and 0, so `sigma=0` leaves the plane unchanged. The reference contracts `1+2λ` and `1+4λ` to `fmadd`, but both products are exact powers-of-two multiples, so nothing changes.

`pow` is the platform libm. On a sweep of 2.4 million sigma/steps points, V8's `Math.pow` and the darwin-arm64 libm matched after the float32 store every time. Before the store, the binary64 values differed in 512 cases. This is the one input not derived bit for bit.

Each filtered plane (ones with a clear `planes` bit are copied) goes through these steps:

1. Load the samples into a packed `width*height` float32 buffer.
2. `horiz_slice_c`: for each row and each step, multiply the first sample by `boundaryscale`, then filter rightwards (`ptr[x] += nu * ptr[x-1]`). Multiply the last sample by `boundaryscale`, then filter leftwards (`ptr[x-1] += nu * ptr[x]`). On a one-sample row the same sample is scaled twice, exactly as the C does.
3. `verti_slice_c`: the same recursion down and up each column, with `sigmaV`'s parameters. The C processes 8-column groups and then single columns. Columns are independent, so the grouping does not matter.
4. `postscale_c`: multiply by `postscale * postscaleV` (a float32 product), then apply `av_clipf(v, 0, 255)` as the compiled code does (`fcsel` on `v > min`, then on `v > max`), so NaN becomes 0.
5. `lrintf`: round half to even, in the default rounding mode.

Rows, columns and samples are independent in each pass. `ff_filter_execute`'s slices therefore never change the bytes, which is verified at one thread and at the default thread count. `sigma=1024:steps=6` overflows the recursion to infinity while `postscale*postscaleV` underflows to 0. Their product is NaN, which clips to 0, matching Native.

### Arithmetic

The reference builds run only the C paths: `ff_gblur_init_x86` requires `HAVE_X86ASM`, and FFmpeg has no aarch64 gblur code. The `PixelArithmetic` profile picks the floating-point shape:

- `aarch64` (darwin-arm64 reference): `vf_gblur.o` contracts every `ptr[x] += nu * ptr[x-1]` to a scalar `fmadd`, in both directions, in rows and in columns (`objdump -d .build/reference/libavfilter/vf_gblur.o`). The postscale multiply and the boundary scalings stay separate `fmul`s. An exact float32 fused multiply-add models this. Native confirms it: a mutation that rounds each operation fails the differential tests.
- `x86_64` (linux-x86_64 reference, `--disable-x86asm`, baseline x86-64 without FMA): every multiply and add rounds. This profile has not been compared with a Linux reference in this change.
- `scalar` (`-cpuflags 0`): the fused shape. `-cpuflags 0` changes nothing for gblur on darwin-arm64.

## Formats

`formats()` is the native `pix_fmts` list in declared order: 60 entries, the `vf_convolution.c` list plus `gbrpf32`, `gbrapf32` and `grayf32`. Frames run here only in the eight-bit planar layouts with frame storage: `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p` and `gbrp`, plus `yuvj` sources on linear chains. Negotiation matches native on every accepted source. Packed RGB with alpha negotiates `gbrap`, which is refused by name before any output on every path. Every 9..16-bit and float member is refused the same way. This codebase has no frame storage for them (`pixelLayout`, the `executableFormat` table), so a 10-bit input such as `gray10le` is a plan-time refusal. It is not a silent conversion.

## Refused forms

- `enable=` gives `Gblur timeline expressions are not implemented`. Runtime commands give `gblur runtime commands are not implemented` (`refusesCommands`). Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and `ff_filter_process_command` on every option.
- Any other option, including `threads` and `thread_type`, gives `Unsupported gblur option`. Out-of-range, NaN or unparsable values give `Invalid gblur sigma|steps|planes|sigmaV: ...`, and Native fails these too.
- Malformed planes or strides, frames or the float workspace over `maxFrameBytes`, invalid settings and invalid time bases fail explicitly. The `AbortSignal` is checked every 64 rows and columns.

## Unsupported scope

- The 9..16-bit and float paths (`src16`/`dst16`, `flt`), `gbrap`, `gbrapf32` and the other formats without frame storage.
- `enable=` timelines and runtime commands. Parameters are fixed at plan time.
- The x86 `ff_gblur_init_x86` assembly, which no reference build runs.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-gblur-convolution.test.ts`:
  - option parsing
  - `set_params` and its fallbacks
  - an independent restatement (literal 8-column groups, BigInt FMA, binary64 tie test for `lrintf`) on every executable format, six sizes, eleven option sets and both arithmetic profiles
  - fused versus rounded divergence
  - refusals
  - actor command refusals, with the actor's arithmetic reaching the kernel
- `tests/differential/video-gblur-convolution.test.ts`: byte-exact against the pinned reference on:
  - the linear and graph planners: 6 formats x 8 sizes (1x1 through 160x90) x 14 gblur settings. Native runs at one thread, at the default thread count and with `-cpuflags 0`.
  - the rawvideo/framecrc CLI on linear, graph, stream (multi-input), activation, producer and pull
  - `-cpuflags 0` CLI rows
  - replayed stream branches
  - BMP/QOI image pipes and PNG
  - refusals before any output on every path
  - negotiation
- `tests/differential/video-negotiation.test.ts`: the transcribed list, in the shared negotiation cases.
