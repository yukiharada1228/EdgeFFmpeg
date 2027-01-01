# convolution video filter

`convolution` is the generic user-matrix filter of `libavfilter/vf_convolution.c`. It is adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-CONVOLUTION`, and the descriptor is in `packages/avfilter/src/video-ops/convolution.ts`. The edge operators ([convolution-edges.md](convolution-edges.md)) and `convolution` share these pieces, which live in `convolution-edges.ts`:

- `avpriv_mirror`
- the float32 fused multiply-add
- the arithmetic-profile switch
- the `filter_frame` input checks
- the output frame builder
- the 57-entry `pix_fmts` list

## Syntax

`convolution[=0m:1m:2m:3m:0rdiv:...:3mode]`, or the named options in any order. Later values override earlier ones. Positional arguments fill the options in declaration order. Matrix strings may contain spaces and `|`.

| Option | Type | Notes |
|---|---|---|
| `0m`..`3m` | `AV_OPT_TYPE_STRING` | Default `0 0 0 0 1 0 0 0 0` (the 3x3 identity). |
| `0rdiv`..`3rdiv` | `AV_OPT_TYPE_FLOAT` | `[0,INT_MAX]`, default `0`, meaning 1/sum of the matrix. |
| `0bias`..`3bias` | `AV_OPT_TYPE_FLOAT` | `[0,INT_MAX]`, default `0`. |
| `0mode`..`3mode` | `AV_OPT_TYPE_INT` | `[0,2]` with the constants `square`, `row` and `column`. Default `square`. The double is range-checked before rounding, so `2.5` fails. |

## param_init

`param_init` runs for all four planes, whatever the format's plane count. A bad `3m` therefore fails a three-plane format too. For each plane:

- `av_strtok(p, " |")` produces the tokens, at most 49. Extra tokens are ignored.
- Each token goes through `sscanf("%d")`: leading white space, an optional sign and decimal digits. The value is converted as a 64-bit integer that saturates (`strtoimax` on darwin, LP64 `strtol` on glibc) and is then truncated to `int`. So `2147483648` becomes `-2147483648`, `99999999999` becomes `1215752191`, and `1.5` and `1e3` read as `1`. A token with nothing to convert (`abc`, `--1`) leaves its zero-initialized slot at 0. These rules were checked against the host libc.
- The sum is accumulated in float32. An even count fails with `number of matrix elements must be odd` (EINVAL).
- `row` and `column` take any odd count as the tap count. `square` needs 9, 25 or 49 elements. Native returns EINVAL with no message here; this implementation says `a square matrix needs 9, 25 or 49 elements`.
- A sum of 0 counts as 1. An `rdiv` of 0 becomes `1. / sum`, computed in binary64 and stored as float32.
- A square identity matrix (`same3x3`/`same5x5`/`same7x7`) is copied, unless `rdiv != 1` or `bias != 0`.

## Kernels

Every output sample sums its taps times the matrix as `unsigned` products and sums, which wrap modulo 2^32:

- square: the `size x size` neighbourhood (`setup_3x3/5x5/7x7`)
- row: along the row (`setup_row`)
- column: down the column (`setup_column`)

Coordinates go through `avpriv_mirror(x, w-1)` and `avpriv_mirror(y, h-1)`, and repeat the reflection for radii larger than the plane. The result is `av_clip_uint8((int)sum * rdiv + bias + 0.5f)`.

`filter_slice` calls the kernel per sample on the `radius` mirrored border samples. It calls it once for the unmirrored middle run, using the pointers set up at `left`. The middle run exists only when the plane is wider than `2*radius`, and then no coordinate in it is reflected. So the split yields the same per-sample sums as setting up each sample.

### Arithmetic

- `aarch64` (darwin-arm64 reference): `vf_convolution.o` converts with `scvtf` and contracts `sum * rdiv + bias` to `fmadd`/`fmla`, in the scalar and NEON loops of all five kernels. It adds `0.5f` with a separate `fadd` and converts with the saturating `fcvtzs`: results beyond int32 clip to 255 or 0. Native confirms this on witnesses where the rounded form differs (for example `270 * 0.06 + 0.3`). A mutation that rounds the product fails the differential tests.
- `x86_64` (linux-x86_64 reference, `--disable-x86asm`, so no `ff_filter_3x3_sse4`; baseline x86-64 without FMA): every operation rounds. `cvttss2si` returns `INT_MIN` for results outside int, which `av_clip_uint8` turns into 0. This profile is modeled from the build configuration. It has not been compared with a Linux reference in this change.
- `scalar` (`-cpuflags 0`): the fused shape.

## Native defects

1. **NULL filter pointer.** `param_init` assigns `filter_3x3/5x5/7x7` only to square matrices that are not the identity. An identity matrix whose copy is then cancelled by `rdiv != 1` or `bias != 0` leaves the eight-bit `filter[i]` NULL, and Native crashes with SIGSEGV on the first frame. Examples: `convolution=0bias=1` on any format, or `convolution=1rdiv=2` on `yuv420p`. These planes are refused at plan time, and only when the format has the plane. `convolution=1rdiv=2` on `gray` runs, because Native never touches plane 1. The refusal message names the plane: `convolution 1m: an identity 3x3 matrix with 1rdiv != 1 or 1bias != 0 is not implemented (Native calls a NULL eight-bit filter and crashes)`.
2. **`filter_column` out-of-bounds writes.** In column mode the slices split columns, and each call processes 16 columns: `dst[off16]` for `off16` in 0..15, past the slice end. This has two effects:
   - With several slice threads, a later slice's last group can run past the output linesize into the start of the next row. This races with the slice that owns those samples and corrupts visible samples at the mirrored border rows. Default-thread Native differs run to run from one-thread Native there.
   - With `-cpuflags 0`, `av_cpu_max_align` drops from 16 (NEON) to 8, so the frame pool's linesizes are `FFALIGN(width, 8)`. The last group of a plane whose width is at most 8 past a multiple of 16 then spills into the next row even at one thread.

   This implementation computes each column exactly once. That equals Native at one filter thread with the default CPU flags, where every linesize is a multiple of 16 and no group leaves its row. The differential tests pin `-filter_threads 1` / `-filter_complex_threads 1` for column mode. They compare `-cpuflags 0` column rows only when no plane's last group spills. The `-cpuflags 0` case with a spilling width is a known gap: Native's result depends on its own linesizes and the input padding bytes, and is not reproduced. Square and row modes split rows and are slice-invariant, which is verified at the default thread count.

## Formats

`formats()` is the `vf_convolution.c` `pix_fmts` list in declared order (57 formats, the `vf_neighbor.c` list). Frames run here only in the eight-bit planar layouts with frame storage: `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p` and `gbrp`, plus `yuvj` sources on linear chains. Negotiation matches native on every accepted source. Packed RGB with alpha negotiates `gbrap`, and every 9..16-bit member is refused by name before any output on every path. This codebase has no frame storage for them, so a 10-bit input is a plan-time refusal, and `filter16_*` is not ported.

## Refused forms

- `enable=` gives `Convolution timeline expressions are not implemented`. Runtime commands give `convolution runtime commands are not implemented`. Native's `process_command` re-runs `param_init`.
- Any other option, including `threads`, `thread_type` and `4m`, gives `Unsupported convolution option`. Out-of-range or unparsable `rdiv`, `bias` and `mode` values give `Invalid convolution <key>: ...`. Bad matrices give `Invalid convolution <n>m: ...`. Native fails all of these.
- The NULL-filter identity planes above.
- Malformed planes or strides, budgets over `maxFrameBytes`, invalid settings and invalid time bases fail explicitly. The `AbortSignal` is checked per row.

## Unsupported scope

- The `filter16_*` kernels, `gbrap` and the other formats without frame storage.
- `enable=` timelines and runtime commands.
- Native's out-of-bounds column writes under slice threads or `-cpuflags 0` (see above).

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-gblur-convolution.test.ts`:
  - `sscanf` and token rules
  - `param_init` (sum, rdiv, copy, identity, sizes, errors)
  - the conversion witnesses
  - an independent restatement of `filter_slice` (literal left/middle/right split, 16-column groups, BigInt modulo-2^32 sums) on every executable format, seven sizes, nine matrices and both profiles
  - refusals, including the NULL-filter planes
  - actor command refusals, with the actor's arithmetic reaching the kernel
- `tests/differential/video-gblur-convolution.test.ts`: byte-exact against the pinned reference on:
  - the linear and graph planners: 6 formats x 8 sizes x 15 convolution settings. These cover the issue's sharpen and 5x5 blur with `rdiv`, automatic rdiv, bias, 7x7, row/column modes up to 49 taps, int32 saturation, wrapped sums, `sscanf` forms and fused-versus-rounded witnesses. Native runs at one thread, at the default thread count (non-column rows) and with `-cpuflags 0`.
  - the CLI paths
  - `-cpuflags 0` CLI rows
  - replayed branches
  - image pipes
  - refusals before output: option errors, matrix errors, NULL-filter crashes, `gray10le`, `gbrap`
  - negotiation
