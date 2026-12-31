# sobel, prewitt, roberts, scharr and kirsch video filters

The five fixed-kernel edge-detection operators of `libavfilter/vf_convolution.c` share one option class (`kirsch/prewitt/roberts/scharr/sobel`), one 3x3 neighbourhood setup with mirrored borders and one slice loop. They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `vf_convolution.c`, `convolution.h` and `avpriv_mirror` in `libavutil/internal.h`. Provenance is in `packages/avfilter/NOTICE-CONVOLUTION-EDGES`; the five descriptors are in `packages/avfilter/src/video-ops/convolution-edges.ts`.

## Syntax

`<name>[=planes:scale:delta]`, or the named options in any order; later values override earlier ones. Positional arguments fill the options in declaration order (three slots).

| Option | Type | Notes |
|---|---|---|
| `planes` | `AV_OPT_TYPE_INT` | Bit mask of the planes to filter, `[0,15]`, default `15`; expression-evaluated, rounded like `llrint`. Cleared planes are copied. |
| `scale` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `1`; the double is range-checked, then stored as float32 (`filterFloatOption`). |
| `delta` | `AV_OPT_TYPE_FLOAT` | `[-65535,65535]`, default `0`; as `scale`. |

The expression constants `default`, `min`, `max`, `none` and `all` are available as in `av_opt_set`.

## Kernels

`filter_slice` runs per plane: a plane whose bit is clear in `planes` is copied (`av_image_copy_plane`); otherwise every output sample reads the 3x3 neighbourhood `c0..c8` (row-major, `c4` the centre) built by `setup_3x3`, whose coordinates go through `avpriv_mirror(x, w-1)`: `-1` reflects to `1` and `w` to `w-2`, and a one-sample dimension reads sample 0. Slices split rows and every row reads only the input frame, so the slice/thread count never changes the bytes (verified with `-filter_threads 1`/`-filter_complex_threads 1` and the default thread count).

| Operator | Kernel |
|---|---|
| sobel | `suma = -c0-2c1-c2+c6+2c7+c8`, `sumb = -c0+c2-2c3+2c5-c6+c8`, `sqrtf(suma*suma + sumb*sumb) * scale + delta` |
| prewitt | `suma = -c0-c1-c2+c6+c7+c8`, `sumb = -c0+c2-c3+c5-c6+c8`, as sobel |
| roberts | `suma = c0-c1`, `sumb = c4-c3`, as sobel |
| scharr | `suma = (-47c0-162c1-47c2+47c6+162c7+47c8)/256.f`, `sumb = (-47c0+47c2-162c3+162c5-47c6+47c8)/256.f`, as sobel |
| kirsch | the eight compass sums (5/-3 weights), `FFMAX` tree, `FFABS(max) * scale + delta` |

The result goes through `av_clip_uint8` of the float-to-int conversion: truncation toward zero, negatives to 0, above 255 to 255. Every operand is bounded (`|result| <= 3825*65535 + 65535 < 2^31`), so the saturating `fcvtzs` (arm64) and `cvttss2si` (x86) rules never apply. The sums are integers exactly representable in float32 (scharr: integers/256); for sobel, prewitt and roberts the squares and their sum stay below 2^24 and are exact, so only scharr's magnitude depends on rounding order. `sqrtf` is correctly rounded (binary64 root of the float32 argument, rounded to float32). Kirsch evaluates one 3826-entry table per frame.

### Contraction

The arithmetic profile of the execution (`PixelArithmetic`, the same value the scale converters use) selects the reference build's floating-point shape:

- `aarch64` (darwin-arm64 reference): `vf_convolution.o` contracts `x * scale + delta` to `fmadd`/`fmla` in all five kernels and computes the magnitude as `fmadd(suma, suma, round(sumb*sumb))`, in the scalar loops and the NEON loops alike (`objdump -d .build/reference/libavfilter/vf_convolution.o`). scharr's order (`sumb` squared first) is confirmed by Native on inputs where the two orders differ. There is no aarch64 assembly for these filters, so `-cpuflags 0` runs the same code.
- `x86_64` (linux-x86_64 reference): configured with `--disable-x86asm`, so `ff_sobel_init_x86` (AVX512ICL `ff_filter_sobel_avx512icl`, which would fuse and saturate differently) is not built, and baseline x86-64 has no FMA: every multiply and add rounds separately. `x86/vf_convolution_init.c` only ever replaces the generic 3x3 convolution and sobel; `-cpuflags 0` changes nothing on this build either.
- `scalar` (`-cpuflags 0` on any backend): runs the contracted kernel, which is what the darwin-arm64 reference produces. The profile does not carry the platform, so on a linux-x86_64 host `-cpuflags 0` with `delta != 0` and a `scale` that is neither 0 nor a power of two can differ from Native Linux by one in rare samples (the contracted and rounded forms agree whenever `delta == 0`, `scale == 0` or `scale` is a power of two). The differential tests restrict `-cpuflags 0` rows to those settings when the reference is x86_64.

The linear planner now passes its negotiated arithmetic to frame operators, and the activation actors pass theirs, so all five paths hand the kernel the same profile the converters use.

## Formats

`formats()` is the native `pix_fmts` list in declared order (57 formats: planar YUV, YUVA, GBR(A)P and gray at every depth, the `vf_neighbor.c` list). Frames run here in the eight-bit planar layouts with frame storage: `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `gbrp` (legacy `yuvj` sources on linear chains). Negotiation matches native on every accepted source; packed RGB with alpha (`argb`, `rgba`, `abgr`, `bgra`) negotiates `gbrap`, which has no frame storage and is refused by name before any output on every path. All 9..16-bit members are refused the same way when negotiated. Plane sizes are `AV_CEIL_RSHIFT` of the frame size for chroma; 1x1, one-column and one-row planes run (mirroring degenerates to the centre sample).

## Refused forms

- `enable=`: `<Name> timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and `process_command`; `refusesCommands` makes the activation actors reject every runtime command with `<name> runtime commands are not implemented`.
- Any other option (including the generic `threads`/`thread_type`): `Unsupported <name> option`. Out-of-range, NaN or unparsable values: `Invalid <name> planes|scale|delta: ...`. Native fails all of these too.
- The generic `convolution` filter is not registered (`Unsupported video filter`).
- Malformed planes or strides, budgets over `maxFrameBytes`, invalid settings and invalid time bases fail explicitly; the `AbortSignal` is checked per row.

## Unsupported scope

- `convolution` (user matrices, row/column modes, the SSE4 `ff_filter_3x3_sse4` path).
- The `filter16_*` kernels for 9..16-bit formats and `gbrap`.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.
- The linux-x86_64 `-cpuflags 0` caveat above.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-convolution-edges.test.ts`: option parsing, `avpriv_mirror`, the float32 FMA against the exact BigInt `fusedMultiplyAdd`, an independent restatement of the five kernels on every executable format, six sizes, fourteen option sets and both arithmetic profiles, refusals, and actor command refusals with the actor's arithmetic reaching the kernel.
- `tests/differential/video-convolution-edges.test.ts`: byte-exact with the pinned reference on the linear and graph planners (6 formats x 6 sizes including 1x1, 2x3, 3x1, 1x5, 17x9, 64x33 x 70 filters, Native at one filter thread and again at default threads with `-cpuflags 0`), the rawvideo/framecrc CLI on linear, graph, stream (multi-input), activation, producer and pull, `-cpuflags 0` CLI rows, replayed stream branches, BMP/QOI image pipes and PNG (pinned PNG decoder plus the main reference), refusals before any output on every path, and negotiation for all five operators.
- Linux x86_64: a draft run inside the pinned `linux/amd64` container (`npm run linux:test`), against a linux-x64 reference rebuilt to its pin `5e43da9a…` (no FMA instruction in its `vf_convolution.o`). The x86_64 profile matched Native on every differential test there, with and without `-cpuflags 0`. The one exception was the PNG test, which cannot run because that container has no PNG oracle builds. This is draft evidence, not GitHub-hosted CI.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
- `tests/integration/convolution-edges-r2.test.ts` with `tests/workers/convolution-edges-r2-fixture.ts`: 48 workerd/R2 runs over the four timed schedulers and the media backend, a publication-fault rollback and refusals that leave the published object untouched.
