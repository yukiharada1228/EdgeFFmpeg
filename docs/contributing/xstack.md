# xstack video filter

`xstack` stacks its inputs at custom positions or in a fixed grid. It is adapted from the xstack branches of pinned FFmpeg 9.0.2 `libavfilter/vf_stack.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and shares hstack's and vstack's synchronization. Provenance is in `packages/avfilter/NOTICE-XSTACK`; the descriptor is `packages/avfilter/src/video-ops/xstack.ts`, the layout and copy code `packages/avfilter/src/video-xstack.ts`.

## Syntax

`xstack[=inputs:layout:grid:shortest:fill]`, or named options.

| Option | Type | Notes |
|---|---|---|
| `inputs` | `AV_OPT_TYPE_INT` | `[2,INT_MAX]`, default 2; at most 32 run here |
| `layout` | `AV_OPT_TYPE_STRING` | one `x_y` item per input, separated by `\|`; each position is a `+` sum of `w<i>`, `h<i>` and non-negative integers |
| `grid` | `AV_OPT_TYPE_IMAGE_SIZE` | columns x rows; sets `inputs` to columns*rows (2 to 32 here); `none` leaves it unset |
| `shortest` | `AV_OPT_TYPE_BOOL` | end at the shortest input |
| `fill` | `AV_OPT_TYPE_STRING` | colour of unused pixels; `none` (default) or a value `av_parse_color` rejects disables filling |

init: `layout` and `grid` together fail (`Both layout and grid were specified. Only one is allowed.`); neither with two inputs is a 2x1 grid, with more inputs it fails (`No layout or grid specified.`). enable= fails with 176 (no timeline).

## Layout

`config_output` follows Native exactly: `av_strtok` skips empty `|`, `_` and `+` tokens and ignores `_` parts after the second; each term is `sscanf` `w%d`, `h%d` or `%d` (whitespace after the letter and trailing text are accepted, `w` terms in the y sum add a width, as written); a term naming its own input, a missing input, a negative integer, a missing item or y part, or an overflow fails configuration (exit 234, Native prints only `Failed to configure output pad on Parsed_xstack_N`; EdgeFFmpeg adds the reason). Plane offsets are `av_image_fill_linesizes(x)` bytes and `AV_CEIL_RSHIFT(y)` rows; the output is the largest item extent. Grids require equal heights per row (`Input 1 height 6 does not match current row's height 4.`) and equal row widths (`Row 1 width 16 does not match previous row width 12.`).

`process_frame` fills the whole frame with the colour when fill is enabled with a custom layout, then copies every input row by row at its offsets; the pts is the first input's. `config_output` calls `ff_draw_init_from_link` and `ff_draw_color` only in the custom-layout branch, so with a grid the draw context stays zeroed, `ff_fill_rectangle` draws nothing and fill only changes format negotiation (grids cover every pixel). The copy is clipped to the packed plane rows, which matches Native only where the layout passes the row-overflow check below.

## Determinism refusals

Native copies inputs on parallel slice threads into a frame whose bytes `ff_get_video_buffer` leaves uninitialized, so three kinds of layout have no determined output and are refused when the output is planned (exit 1, `unsupported-filter` on the timed paths):

- items whose subsampled rows overflow the output plane (`xstack layouts whose subsampled rows overflow the output plane row are not implemented (Native writes the excess into the next row, depending on the CPU alignment)`): `process_slice` copies `item->linesize` bytes for `item->height` rows with `av_image_copy_plane` unclipped, and odd widths or heights give `ceil(a/2)+ceil(b/2) = ceil((a+b)/2)+1` chroma bytes or rows. The frame pool (`libavfilter/framepool.c`) aligns the width and each linesize to `av_cpu_max_align` (8, 16, 32 or 64 depending on the CPU and `-cpuflags`) and allocates `FFALIGN(h, align)` rows plus `align` bytes. A layout runs only if, for every alignment, the excess lands in linesize padding, in rows below the plane or in that slack; otherwise Native writes it into byte 0 of the next visible row (yuv420p 7x4+9x4 or 63x4+65x4 grids, nv12 31x4+33x4 side by side) or past the buffer (yuv420p 64x15 over 64x17);
- items that overlap in any plane (`xstack layouts whose inputs overlap are not implemented (Native copies them on parallel slice threads)`), including three odd-width inputs side by side on horizontally subsampled layouts, which share a chroma column;
- without fill, output bytes no item covers (`xstack layouts that leave output pixels uncovered are implemented only with fill`).

Differential tests pin Native to `-filter_threads 1`.

## Formats

Without fill, `formats()` is `ff_formats_pixdesc_filter(0, BITSTREAM | HWACCEL | PAL)` and every format with frame storage runs (the copy is format-agnostic). With fill it is `ff_draw_supported_pixel_formats(0)`; the fill is drawn in gray, yuv420p, yuv422p, yuv444p, yuva420p, nv12, rgb24, bgr24, rgba, bgra, gbrp, argb and abgr, and, with a custom layout, other formats are refused (`xstack fill in pixel format nv21 is not implemented`). A grid with fill runs in every negotiated format and is not drawn, as in Native.

## Paths and refusals

Role `join` on the graph, stream, actor and timed paths (`refusesCommands`), with hstack's framesync profile (every input sync 1, stop before the first frame, repeat or with `shortest` stop after the last). Also refused: random fill colours, layout values beyond int, quoting, option files, generic threads options and runtime commands. The media backend's PNG output path runs only one-input `-vf` chains, so PNG sheets are compared in two stages (xstack rawvideo, then the PNG encoder against the PNG oracle, which has no xstack filter).

## Evidence

- `tests/unit/video-xstack.test.ts` — option parsing and init, the descriptor and format queries, an independent restatement of the layout arithmetic (offsets, chroma rounding, extents, grids), configuration reasons, the overlap and coverage refusals, an independent restatement of Native's unclipped chroma copy for every pool alignment checked against the row-overflow refusal on 2x1 and 1x2 grids (widths and heights 1 to 40), the undrawn grid fill, and an independent restatement of the fill-and-copy output on six layouts.
- `tests/differential/video-xstack.test.ts` — against the pinned reference binary with `-filter_threads 1`: 13 graphs (default grid, grids, w/h sums, integer offsets, sscanf and av_strtok quirks, fill colours, different input sizes, two inputs with `shortest`) on the frame-graph API in 14 formats at even and odd sizes (246 cases); the graph, stream, actor, activation and pull CLI paths in six formats, framecrc and rawvideo (780 runs); framemd5 on the media graph path and its hashes on the three timed paths; PNG sheets; 16 Native errors on five paths; the determinism, fill-format and option refusals; four row-overflow layouts refused on the graph, activation and pull paths while Native exits 0 and four overflowing layouts whose excess stays invisible byte-exact on the graph, actor, activation and pull paths; grids with fill (nv21, yuv420p, gbrp) byte-exact on four paths and equal to Native's unfilled grid.
