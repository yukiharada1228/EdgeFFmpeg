# colorspace video filter

`colorspace` converts YUV video between colour spaces: the matrix (`space`), the primaries, the transfer characteristics and the range, optionally changing the bit depth and chroma subsampling. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorspace.c`, `libavfilter/colorspace.c` and the `colorspacedsp` templates (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORSPACE`; the descriptor is `packages/avfilter/src/video-ops/colorspace.ts`.

## Syntax

`colorspace[=all:space:range:primaries:trc:format:fast:dither:wpadapt:clipgamut:iall:ispace:irange:iprimaries:itrc]`, or the named options in any order. Values are `AV_OPT_TYPE_INT` unit constants or numbers (`fast` is a bool), with Native's ranges and error statuses (EINVAL 234, ERANGE 222, option not found 8).

| Option | Values | Notes |
|---|---|---|
| `all`, `iall` | `bt470m bt470bg bt601-6-525 bt601-6-625 bt709 smpte170m smpte240m bt2020` | Sets primaries, transfer and matrix together (`default_prm/trc/csp`); `all=bt2020` with a 12-bit output picks `bt2020-12` |
| `space`, `ispace` | `bt709 fcc bt470bg smpte170m smpte240m ycgco gbr bt2020nc bt2020ncl` | `ispace` keeps the pinned `AVCOL_PRI_NB - 1` upper bound |
| `range`, `irange` | `tv mpeg pc jpeg` | The output range defaults to the frame's own range (not `irange`) |
| `primaries`, `iprimaries` | `bt709 bt470m bt470bg smpte170m smpte240m smpte428 film smpte431 smpte432 bt2020 jedec-p22 ebu3213 vgamut` | |
| `trc`, `itrc` | `bt709 bt470m gamma22 bt470bg gamma28 smpte170m smpte240m linear srgb iec61966-2-1 xvycc iec61966-2-4 bt2020-10 bt2020-12 vlog` | Only the transfers of `transfer_characteristics[]` convert; others fail like Native |
| `format` | `yuv420p yuv420p10 yuv420p12 yuv422p yuv422p10 yuv422p12 yuv444p yuv444p10 yuv444p12` | The output pad's own list; other AVPixelFormat numbers are refused |
| `fast` | bool | Skips the primaries and transfer conversion (yuv2yuv fast path when the subsampling is unchanged) |
| `dither` | `none fsb` | Floyd-Steinberg error diffusion in `rgb2yuv_fsb` |
| `wpadapt` | `bradford vonkries identity` | Whitepoint adaptation between different whitepoints |
| `clipgamut` | `none rgb` | Clips the gamma LUTs to `[0, 28672]` |

`init()` fails when the output matrix has no luma coefficients: `Please specify output colorspace`, `Unsupported output color property N` or `Unsupported output colorspace N (name)` (EINVAL).

## Frame properties

The input properties are the frame's colour fields (`VideoFrameData.metadata.colorPrimaries/colorTransfer/colorSpace/colorRange`, numbers or their `av_color_*_name` spellings; a yuvj frame is full range), overridden by `iall` then by the individual `i*` options, exactly as `create_filtergraph` selects them. rawvideo frames carry none, so their primaries, transfer and matrix must come from the options. Every output frame gets Native's colour properties (`out_csp`, the range, primaries and transfer of `filter_frame`) in its metadata, which the converters downstream read.

`create_filtergraph` runs in Native's order and fails with Native's messages: input primaries, output primaries (`Please specify output primaries`), input transfer, output transfer, input colorspace, ranges. The failures the options alone decide are raised at plan time (status 234, no output opened); the ones that depend on the frame's properties are raised when the first frame arrives, as Native does (status 234, no byte written). Odd sizes fail `config_props` with `Invalid odd size (WxH)` (AVERROR_PATCHWELCOME, status 176).

## Kernel

The coefficient tables are the `int16_t` storage of `lrint()` of the double computations: `ff_fill_rgb2xyz_table`, the whitepoint conversion, the 3x3 inversions and products, the RGB/YUV matrices with the YCgCo and GBR special cases, the range offsets of `get_range_off`. clang contracts the multiply-adds of `ff_matrix_invert_3x3`, `ff_matrix_mul_3x3`, the rgb2xyz and whitepoint dot products and the delinearize branches of `fill_gamma_table` to `fmadd` on the reference build; they are modelled with `fusedMultiplyAdd`. 129161 random option/property/format combinations (including errors) were checked against the pinned `vf_colorspace.c` compiled with the reference build's flags (its object code is identical to the reference's) and linked against the reference `libavfilter.a`; the gamma LUTs matched on every entry.

The per-pixel kernels are integer: `yuv2rgb` (nearest-neighbour chroma at luma resolution), `apply_lut` twice around `multiply3x3` when the primaries or transfer differ, then `rgb2yuv` (block-mean chroma) or `rgb2yuv_fsb`; `yuv2yuv` when `fast=1` (or matching primaries and transfer) keeps the subsampling; `av_frame_copy` when nothing changes. 32-bit wrap-around, `av_clip_int16` and the pixel clips are reproduced.

## Formats

`formats()` is `query_formats`' list in declared order: `yuv420p yuv422p yuv444p`, their 10- and 12-bit members, then `yuvj420p yuvj422p yuvj444p`; with `format=` the output pad takes that format alone. Frames run here in the eight- and ten-bit layouts; twelve-bit links have no frame storage and are refused. Ten-bit links run on linear chains (where `colorspace` joins the high bit depth operators); the frame-graph and activation negotiators refuse them by name. Negotiation matches Native on every accepted source: packed RGB and `gbrp` convert to `yuv444p`, `nv12`, `nv21` and `yuva420p` to `yuv420p`, the yuvj sources keep their legacy links, and `gray` (converted to `yuvj444p`) is refused.

## Refused forms

- `enable=` (TIMELINE_GENERIC) and runtime commands.
- `dither=fsb` when `convert()` would run more than one slice job (`FFMIN((h + 1) >> 1, filter threads) > 1`): Native's jobs share one `rnd_scratch` set, so the diffused rows race. Use `-filter_threads 1` (`-filter_complex_threads 1` for `-filter_complex` graphs, or the actors' one-thread profile); the timed CLI, which has no `-filter_threads`, runs it on two-row frames only.
- `format=` to the planar eight-bit format of a yuvj link with the same subsampling, unless the options rule out pass-through: Native's `av_frame_copy` between the two formats fails with EINVAL (`Error while filtering`), and frames here store both links alike.
- Format conversions downstream other than eight-bit planar YUV to packed/planar RGB or eight-bit planar YUV with a matrix of the converter's table (`bt709 fcc bt470bg smpte170m smpte240m bt2020nc`): Native converts grey targets between colorspaces and fails YCgCo/GBR negotiation.
- Multi-input filters downstream (hstack, vstack, overlay, ...): Native negotiates one colorspace and range across their inputs and converts the branches that differ.
- Outputs other than the rawvideo encoder in the `rawvideo`, `framecrc` or `framemd5` muxers: Native's encoder takes the colour properties from the first filtered frame and the muxers and encoders that record them (yuv4mpegpipe, MPEG-1/2, PNG, Matroska, MOV, ...) would differ.
- Upstream `setparams` colour properties (frames here do not carry them): refused by the activation planner.
- Twelve-bit input or output links; `format=` numbers outside the nine named formats.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function (the tables are cached per configured step, formats and frame properties, as `create_filtergraph` caches them).

## Evidence

- `tests/unit/video-colorspace.test.ts` — option parsing and errors, `create_filtergraph` tables pinned from the compiled pinned source, an independent naive restatement of every kernel on every layout and depth, and the refusals.
- `tests/differential/video-colorspace.test.ts` — byte-exact comparisons with the pinned reference binary (`-filter_threads 1` where dithering runs) on all five paths, conversions before and after the filter, Native's option, init, configuration and odd-size failures, the refusals, and negotiation.
