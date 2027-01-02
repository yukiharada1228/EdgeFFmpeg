# noise video filter

`noise` adds per-component noise from precomputed tables. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_noise.c` and `vf_noise.h` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-NOISE`; the descriptor is `packages/avfilter/src/video-ops/noise.ts`, and the generator is the shared `av_lfg` port in `packages/avutil/src/lfg.ts`.

## Syntax

`noise[=all_seed:all_strength:all_flags:c0_seed:c0_strength:c0_flags:...:c3_flags]`, or named options in any order. As in `ff_filter_opt_parse`, positional values follow the AVOption order and skip the aliases (`alls`, `allf`, `c0s`, `c0f`, ...). Later values override earlier ones; aliases share their field.

| Option | Type | Notes |
|---|---|---|
| `all_seed`, `c0_seed` ... `c3_seed` | `AV_OPT_TYPE_INT` | `[-1, INT_MAX]`, default `-1`. `init` sets every component's seed to `all_seed`, or to `123457` when it is negative: the per-component seeds are accepted and ignored, as in Native. |
| `all_strength`/`alls`, `cN_strength`/`cNs` | `AV_OPT_TYPE_INT` | `[0, 100]`, default `0`. A non-zero `all_strength` replaces every component's strength. |
| `all_flags`/`allf`, `cN_flags`/`cNf` | `AV_OPT_TYPE_FLAGS` | Constants `u` (uniform, 1), `t` (temporal, 2), `a` (averaged, 8), `p` (pattern, 16), combined with `+`/`-` through opt.c's flag rules. A non-zero `all_flags` replaces every component's flags. |

Integer values are decimal literals, the `default/min/max/none/all` names and the unit constants; other expressions are refused (`Only numeric noise ... values are implemented`).

## Kernel

`init_noise` seeds one `AVLFG` per component with `seed + comp*31415` and fills a 5120-entry `int8_t` table: uniform values `RAND_N(strength) - strength/2` (halved or thirded and offset by the pattern term for `p`/`a`), or Box-Muller Gaussian values scaled by `strength/sqrt(3)`, clipped to `[-128, 127]` through float. One `RAND_N(6)` draw per entry may repeat the pattern phase. It then draws 4096x3 `prev_shift` offsets. `filter_frame` draws 4096 `rand_shift` values per component with a strength on the first frame, and on every frame for temporal components. Each row `y` adds `noise[rand_shift[y & 4095] + x]` with `av_clip_uint8` (`ff_line_noise_c`), or for averaged components sums the three `prev_shift` rows and applies `src + ((n*src) >> 7)` on the source byte read as `int8_t` (`ff_line_noise_avg_c`), then rewrites `prev_shift[ix][shift % 3]`. Rows wider than 4096 bytes are split into several calls with the same shift. Components with strength 0 copy their plane.

On the darwin-arm64 reference build (`vf_noise.o`) the divisions by `UINT_MAX + 1.0` and `(float)UINT_MAX` are exact multiplications by 2^-32, `x1*x1 + x2*x2` and `y1/2 + patt*strength*0.35` are fused (`fmadd`), the clip runs as `fmaxnm`/`fminnm` on a float (so NaN clips to -128), and the table stores go through `fcvtzs`/`strb`. `log` is the libsystem_m port. All of these are reproduced. The x86 SIMD line functions are not ported; the reference runs the C paths.

## Formats

`formats()` is Native's `query_formats`: every pixdesc entry with `AV_PIX_FMT_FLAG_PLANAR` and a first component depth that is a multiple of 8, in AVPixelFormat order (53 formats). Frames run only in the eight-bit members with frame storage: `yuv420p`, `yuv422p`, `yuv444p`, `yuvj420p`, `yuvj422p`, `yuvj444p`, `nv12`, `nv21`, `yuva420p` and `gbrp`. Bytes per plane follow `av_image_fill_linesizes` (the interleaved NV chroma row is `2*ceil(w/2)` bytes, processed with component 1's parameters), and heights follow `config_input`.

Negotiation matches Native on every accepted source. `rgb24`/`bgr24` become `gbrp`, and the planar sources keep their own format. `gray` (which Native converts to `yuvj444p`) and the packed RGBA sources (which become `gbrap`) are refused by name before any output opens.

## Paths and state

All five paths are flagged. Temporal and averaged components carry state from frame to frame. Configurations where any component with a strength has the `t` or `a` flag are refused on the stateless linear, graph and stream paths before output (`geometry`), with `noise temporal (t) or averaged (a) flags carry state from frame to frame, which is implemented on the actor and timed paths only`. The actor and timed paths run one `NoiseState` per stream (`instance`). Frame-invariant configurations share one state per step on the scoped paths, since the first frame's shifts are then every frame's.

## Refused forms

- `enable=` (Native: timeline support), generic options (`threads`, ...), runtime commands (`refusesCommands`).
- Formats outside the ten eight-bit layouts (16-bit, float, `gbrap`, `yuva422p`, ...).
- Option errors keep Native's messages: out-of-range values (`Result too large`), unknown flag names and non-numeric values (`Invalid argument`), unknown options (`Option not found`).

## Evidence

- `tests/unit/video-noise.test.ts`: option parsing, an independent restatement of `av_lfg` (its own MD5), `init_noise` and `filter_frame` over several frames on every executable layout (including rows wider than `MAX_RES`), and refusals.
- `tests/differential/video-noise.test.ts`: byte-exact comparisons with the pinned reference on the linear plan (raw and testsrc fixtures), the media CLI (rawvideo, framecrc), filter_complex graphs, replay streams, the activation actors with framemd5 (temporal, averaged and both), and the timed backend on both schedulers. It also covers option failures and refusals before output, and negotiation.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
