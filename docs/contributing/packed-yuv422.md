# Packed 4:2:2 pixel formats (yuyv422, uyvy422, yvyu422)

The three packed 8-bit 4:2:2 layouts have frame storage: `yuyv422` (Y0 U Y1 V), `uyvy422` (U Y0 V Y1) and `yvyu422` (Y0 V Y1 U). They run through declared rawvideo demuxing and muxing, the rawvideo encoder and stream copy, framecrc/framemd5 hashing, the linear filter chain (`null`, `copy`, `format`, `vflip`, `scale`) and the swscale conversions below, with `-sws_flags bicubic|bilinear|fast_bilinear|neighbor`. The reference is pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`); provenance is in `packages/swscale/NOTICE-PACKED-YUV422`, the converter is `packages/swscale/src/packed-yuv422.ts`.

Y210, AYUV, UYYVYY411 and the other packed YUV layouts are not part of this item.

## Layout

`pixelLayout` gives one plane of four-byte macropixels. Rows are `4 * ceil(w / 2)` bytes, as `av_image_fill_linesizes` computes them: for odd widths the last macropixel still carries U and V, and its second luma byte is padding. Rawvideo frames are `4 * ceil(w / 2) * h` bytes.

## Container paths

Declared rawvideo input (`-f rawvideo -pix_fmt uyvy422 -s WxH`) goes to rawvideo (encode or `-c copy`), framecrc and framemd5 (with or without `-bitexact`), with the existing time selection, frame limits and output rate options. lavfi sources (`color`, `testsrc`, the bar sources) convert to the packed layouts through the output scaler. Native refuses the layouts for yuv4mpegpipe (status 183), and this port reproduces that message and status. FFV1 and Matroska/AVI rawvideo are refused before output.

## Conversions

Partners are `yuv420p`, `yuv422p`, `yuv444p`, `gray`, `rgb24` and `rgba`, in both directions, plus the packed layouts among themselves. Any other pairing is refused. Conversion follows the legacy swscale path (`sws_scale_frame` only picks the ops backend with `SWS_UNSTABLE`):

| Pair (same size) | Native path | Arithmetic |
|---|---|---|
| Same packed format | `packedCopyWrapper` | copy |
| `yuyv422`/`uyvy422` → `yuv422p` | `yuyvToYuv422Wrapper` / `uyvyToYuv422Wrapper` | unpack |
| `yuyv422`/`uyvy422` → `yuv420p` | `yuyvToYuv420Wrapper` / `uyvyToYuv420Wrapper` (NEON `interleaved_yuv_to_planar`) | luma copied, chroma `(top + bottom) >> 1` per row pair |
| `yuv422p` → `yuyv422`/`uyvy422` | `yuv422pToYuy2Wrapper` / `yuv422pToUyvyWrapper` | interleave |
| `yuv420p` → `yuyv422`/`uyvy422` with `neighbor` or an effective `fast_bilinear` | `planarToYuy2Wrapper` / `planarToUyvyWrapper` (`yv12toyuy2`, "LQ") | chroma row advances after every odd row *of the slice*; each slice starts at chroma row `sliceY >> 1` |
| Everything else, and every size change | generic scaler | see below |

The generic scaler reads a packed source through `yuy2ToY_c`/`yuy2ToUV_c`, `uyvyToY_c`/`uyvyToUV_c` and `yvy2ToUV_c`. These copy bytes, so the source is unpacked to its planar `yuv422p` twin and the existing horizontal, vertical and RGB stages run unchanged, including the generic `yuv2rgb` writers. A planar `yuv422p` source would take `ff_yuv2rgb` at even heights instead. A packed target uses the `yuv2422` writers, which `packed_vscale` selects per output row:

- **One luma tap, and one chroma tap or two normalized chroma taps:** `yuv2422_1`. Luma rounds `(buf + 64) >> 7`. Below `uvalpha` 2048 chroma takes only the first line; from 2048 up it takes the rounded pair average `(u0 + u1 + 128) >> 8`. This differs from the weighted planar writer. For example, `yuv420p` to a packed layout of the same size under `bilinear` alternates first-line and averaged chroma rows.
- **Two normalized taps on both:** `yuv2422_2`. `(b0 * (4096 - a) + b1 * a) >> 19`, with no rounding term.
- **Otherwise:** `yuv2422_X`. `1 << 18` rounding, then `>> 19`.

In all three cases the four values of a macropixel are clipped to 0..255 only when one of them has bit 8 set. A gray source never runs the chroma scaler (`fill_ones` sets every chroma intermediate to `1 << 14`), but its chroma vertical filter still spans the source height and takes part in choosing the writer. Gray luma gets `lumRangeFromJpeg`, and a gray target gets the full-range conversion.

## Scaler flags

`-sws_flags` is an output option. The ffmpeg CLI puts it in the output group's `sws_dict`, which reaches the `scaler_out` of `-s` and the auto-inserted converters. Before `-i` it lands in the input group's dictionary, which no scaler reads, so bicubic stays in effect. This port behaves the same way. The plain constants `bicubic`, `bilinear`, `fast_bilinear` and `neighbor` are modelled with `initFilter` and the aarch64 filter alignment (horizontal 4; vertical 2, or 1 for one-tap filters):

- `fast_bilinear` falls back to `bilinear` when `srcW < 8` or `dstW <= 8`, as `sws_init_context` does. Otherwise 8-bit sources use `ff_hyscale_fast_c` for luma and `ff_hcscale_fast_c` for chroma, even on unscaled axes. The chroma weights sum to 127 (`xalpha ^ 127`), so unscaled chroma comes out `(127u + 64) >> 7`. RGB sources keep `hScale16` with the two-tap `SWS_FAST_BILINEAR` filter and always read paired chroma. The vertical filter is that two-tap branch at every ratio.
- The `-sws_flags` value must be a single one of these constants. Other algorithms (`area`, `gauss`, `lanczos`, …), modifier flags (`accurate_rnd`, `full_chroma_int`, …), `+`/`-` combinations and names `sws_flags` does not define are refused before output. Native rejects `point` with status 234 after opening its output. Non-bicubic flags are refused with `-vf` filters (those scalers would need the flags too) and for conversions without a packed side.

## Slices and threads

Rows of the generic scaler do not depend on the slice split, and neither do the unpack/interleave wrappers. `yuyvtoyuv420` slices stay even (`dst_slice_align` 2). The LQ interleaver does depend on the split: with an odd `ceil(h / threads)` and several slices, a slice starting on an odd row reads other chroma rows than a single slice would. Native's default thread count is the host CPU count (10 on the reference machine), so from four rows up this conversion runs only with an explicit `-filter_threads`, which is then modelled exactly. Without one it is refused, because the result depends on the host.

## Refused before output

- Odd output widths into a packed layout. The writers emit `(dstW + 1) >> 1` macropixels, and the odd column takes an intermediate luma sample past the width. The interleavers leave that column unwritten.
- `yuyv422`/`uyvy422` → `yuv420p` at an odd height and unchanged size. The C and NEON kernels leave the last chroma row unwritten. With several slices the one-row tail slice crashes the NEON kernel (Native exits on a bus error).
- The x86 arithmetic profile for the generic path and the `yuyvtoyuv420` kernels (MMXEXT/SSE2 writers and `pavgb` rounding that the pinned arm64 reference cannot verify).
- Non-bicubic scalers on the scalar profile.
- Full-range YUV sources.
- Other formats.

## Filter negotiation

The shared negotiation table already lists the three formats (vf_scale input and output). They are now frame storage, but only `null`, `copy`, `format`, `vflip` and `scale` may consume a packed link. Any other operator whose input negotiates one is refused with `Video filter <name> input negotiates <format>, which is not implemented`; `il` and `field` are examples, since Native lists the packed layouts for them. Operators whose Native lists lack the packed layouts (`hflip`, `crop`, `negate`, `swapuv`, …) get an automatic conversion, as in Native. `format` without `pix_fmts` now also lists the packed layouts. The frame-graph (`-filter_complex`), replay stream, activation and timed planners keep their executable table, so packed links are refused there before output.

## Evidence

All comparisons are byte-exact against the pinned Native binary.

`tests/differential/packed-yuv422.test.ts`:

- 165 identity commands: three formats, five sizes including odd ones, and eleven rawvideo/copy/framecrc/framemd5/time/rate/format variants.
- 678 same-size conversion commands: 42 pairs, six sizes, and the `-pix_fmt`, `-vf format` and `null,format,vflip` forms.
- 932 scaled commands: 39 pairs, four scalers and six geometries, including same size, fast-bilinear fallback and odd target heights.
- 144 slice commands at `-filter_threads` 1, 3, 8 and 10.
- 84 filter chains, each on the CLI and the plan API.
- 21 `-cpuflags 0` conversions.
- 5 padded-stride API conversions.
- Refusal cases that check no output is opened, together with the Native statuses for the refused forms.

Other tests:

- `tests/unit/packed-yuv422.test.ts` restates the layouts, readers, wrappers, LQ slicing, point sampling, both two-tap writers, the 127-weight fast chroma and gray sources independently. It also checks refusals, budgets, cancellation and the filter plan.
- `tests/differential/video-negotiation.test.ts` checks the allowlist against Native's showinfo picks: 227 cases where Native picks a packed layout, 191 of which run and 36 of which are refused by name. The table-wide test now covers the packed sources too (counts 3239/2101). That test still fails on the base commit at its first `rgb0|bgr0|0rgb` case.
- The lavfi source suites compare packed targets of the bar, `color` and `testsrc` sources.

Not covered: the Workers suite was not run for this item, and the Linux reference was not exercised.
