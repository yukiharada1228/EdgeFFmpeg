# cas video filter

`cas` is AMD FidelityFX Contrast Adaptive Sharpening: each sample is sharpened with a weight derived from the local 3×3 contrast. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_cas.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-CAS`; the descriptor is `packages/avfilter/src/video-ops/cas.ts`.

## Syntax

`cas[=strength:planes]`, or the named options in any order (two positional slots).

| Option | Type | Notes |
|---|---|---|
| `strength` | `AV_OPT_TYPE_FLOAT` | Sharpening strength, `[0,1]`, default `0` |
| `planes` | `AV_OPT_TYPE_FLAGS` | Plane mask, default `7`; the declared `[0,15]` range is not enforced natively |

`planes` follows `set_string_number`/`write_number` for flags without a unit: the value splits at `+`/`-` into terms (at most 255 characters each); each term is an expression with the constants `default=7`, `max=15`, `min=0`, `none=0`, `all=-1`; a leading `+` ORs it into the current value, a leading `-` clears its bits, otherwise it replaces the value. A NaN term, a value outside `[-1.5, 0xFFFFFFFF+0.5]` or a fractional value (`llrint(d*256) & 255`) is refused; the stored int is `llrint(d)` (so `4294967295` and `all` store `-1`).

## Kernel

Per frame `strength = -lerpf(16.f, 4.01f, s)`. For each selected plane (`(1 << p) & planes`, over every component including alpha) and each sample, the window is clamped at the plane edges: `mn = min(cross) + min(cross, corners)`, `mx = max(cross) + max(cross, corners)`, `amp = sqrtf(av_clipf(FFMIN(mn, 511 - mx) / (float)mx, 0, 1))`, `weight = amp / strength`, and the output is `av_clip_uint8(((b + d + f + h)*weight + e) / (1.f + 4.f*weight))`. Unselected planes are copied. The kernel reads a separate input frame, so native's slice count cannot change the output.

On the reference build `lerpf` and both multiply-adds of the output expression compile to `fmadd`, and `av_clipf` to `fmaxnm`/`fminnm`, so the `0/0` of a flat black window clips to `amp = 0` and the sample passes unchanged (verified in `vf_cas.o`). The port models them with `fma32` and a NaN-to-0 clip.

## Formats

`formats()` is the native `pix_fmts` list in declared order (57 formats, the `vf_pixelize.c` list): gray, planar YUV with `yuvj`, GBRP, YUVA and GBRAP at 8–16 bits. Frames run only in `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p` and `gbrp` (and the `yuvj420p/422p/444p` sources through their shared storage). Negotiation: `rgb24`/`bgr24` become `gbrp`, `nv12`/`nv21` become `yuv420p`, the planar and gray sources keep their format; the four packed RGBA sources (native picks `gbrap`) are refused by name before any output is opened.

## Refused forms

- `enable=`: `Cas timeline expressions are not implemented`; runtime commands are refused by the actors with `cas runtime commands are not implemented`.
- Any other option: `Unsupported cas option`; invalid values fail like native before output.
- Frames outside the executable set, malformed storage, budgets and invalid time bases fail explicitly; `AbortSignal` is checked per row.

## Unsupported scope

- The 16-bit kernel (`cas_slice16`) and the `yuv410p`, `yuv411p`, `yuv440p`, `yuva422p`, `yuva444p`, `gbrap` layouts are not ported.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-cas.test.ts` — option parsing including the flags terms, an independent restatement using the exact integer FMA on every executable layout and plane mask (including 1-pixel-wide and 1-pixel-high planes and the flat black window), refusals and actor commands.
- `tests/differential/video-cas.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths, invalid options before output, and negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list.
