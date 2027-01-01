# tile video filter

`tile` lays successive frames out in a grid, one output frame per `nb_frames - overlap` input frames: the contact-sheet half of `-vf thumbnail=50,scale=320:-1,tile=4x4 -frames:v 1` and `-vf framestep=10,tile=3x3` (see [thumbnail.md](thumbnail.md) and [framestep.md](framestep.md)). It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_tile.c` and the `drawutils.c` rectangle helpers (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-TILE`; the descriptor is `packages/avfilter/src/video-ops/tile.ts`, the converter `packages/avfilter/src/video-tile.ts`.

## Syntax

`tile[=layout:nb_frames:margin:padding:color:overlap:init_padding]`, or the named options in any order (later values win; `av_opt_get_key_value` whitespace and trailing separators as Native).

| Option | Type | Notes |
|---|---|---|
| `layout` | `AV_OPT_TYPE_IMAGE_SIZE` | columns x rows through `av_parse_video_size` (abbreviations such as `vga` included), default `6x5` |
| `nb_frames` | `AV_OPT_TYPE_INT` | `[0,INT_MAX]`, 0 means columns*rows; larger than columns*rows fails init (`nb_frames must be less than or equal to 2x2=4`) |
| `margin`, `padding` | `AV_OPT_TYPE_INT` | `[0,1024]`, outer border and inner gap in pixels |
| `color` | `AV_OPT_TYPE_COLOR` | full `av_parse_color` (hex forms, the 140 names, `@` alpha), default `black` |
| `overlap` | `AV_OPT_TYPE_INT` | `[0,INT_MAX]`; at or above `nb_frames` it becomes `nb_frames-1` (Native only warns) |
| `init_padding` | `AV_OPT_TYPE_INT` | `[0,INT_MAX]`; below `nb_frames` it is the first tile index, otherwise ignored (Native only warns) |

INT values go through `set_string_number`/`write_number`: decimal literals range-checked as doubles and stored with `llrint` (`overlap=2.5` is 2), the `default/max/min/none/all` words and the strtod inf/nan spellings. Native statuses: 8 unknown option, 222 out of range, 234 malformed value, `No option name near`, init and configuration errors (`Tile size 100000x100000 is insane.`, `Combination of Tile size ... overflows.`, `Total width 300000000x8 is too much.`), 176 for `enable=` (tile has no timeline).

## Behaviour

- `config_props`: output `columns*iw + (columns-1)*padding + 2*margin` by the same for rows, input aspect, time base kept, frame rate `av_mul_q(rate, 1/(nb_frames-overlap))`.
- `filter_frame` (under the default activate, `packages/avfilter/src/video-legacy-rate.ts`): a new sheet takes the first frame's pts, duration and metadata; it is filled with the colour when `margin`, `padding` or (first sheet only) `init_padding` is set; the overlapped tiles of the previous sheet are copied; the frame goes to tile `current`; the `nb_frames`-th frame completes the sheet (remaining tiles blank, `current = overlap`).
- At EOF `request_frame` completes a partial sheet and returns 0, so the output EOF follows at the next request; a non-EOF input status ends without flushing. The status timestamp is `guess_status_pts` (the input EOF pts, else the last frame's).
- `ff_copy_rectangle2`/`ff_fill_rectangle` use `x >> hsub` corners and `AV_CEIL_RSHIFT` sizes, so odd tile sizes on subsampled layouts overlap a chroma column, written in tile order. Writes are clipped to the packed plane rows.

## Formats

`formats()` is `ff_draw_supported_pixel_formats(0)` (pad's `padNativePixelFormats`). Frames are drawn in gray, yuv420p, yuv422p, yuv444p, yuva420p, nv12, rgb24, bgr24, rgba, bgra (pad's certified draw contexts) and gbrp, argb, abgr (added for tile and xstack fill); any other negotiated format (nv21, yuvj, high bit depth) is refused at plan time: `tile in pixel format nv21 is not implemented`.

## Paths and refusals

Role `rate` on the actor and timed paths (`chainOnly`, `refusesCommands`): single-input chains of the timed backend with declared rawvideo input; `createMediaBackend` and graphs with split/join filters refuse it. Refused before output (exit 1, `unsupported-filter`): `layout=none` (init divides by zero), margins beyond INT_MAX, `random`/`bikeshed` colours, expression values, quoting, option files, the generic threads options, runtime commands. Sheets beyond the frame bound and the two held sheets beyond the state budget are refused with `resource-budget`.

## Output formats

The timed backend writes rawvideo and framecrc only. Native framemd5 is matched through per-frame MD5 of the rawvideo output; a PNG sheet is matched in two stages (the timed rawvideo sheet, then the media backend's PNG encoder against the PNG oracle encoding Native's sheet), because the timed backend has no PNG or framemd5 muxer and the PNG oracle build has no tile filter.

## Evidence

- `tests/unit/video-tile-thumbnail-framestep.test.ts` — option parsing and statuses, descriptors, clocks and geometry, an independent naive restatement of the sheets on full-resolution layouts (180 runs with overlap, init_padding, margins and partial sheets), the subsampled corner rule, the default-activate order (flush, then EOF on request), budgets and release accounting.
- `tests/differential/video-tile-thumbnail-framestep.test.ts` — against the pinned reference binary: 42 chains of tile, thumbnail and framestep (alone, together and with trim/setpts/select/fps/format/hflip) under nine time profiles (`-ss`, `-t`, `-frames:v`, `-r`, every `-fps_mode`) on 72 rawvideo sources (gray/yuv420p/rgb24, 8x6 and 7x5, three rates, 0/1/5/11 frames): 1512 rows each on the activation and pull schedulers and 378 on each of producer, read-frames, queued and scheduled, through `-vf` and `-filter_complex`, framecrc and rawvideo; 312 runs over 13 formats at even and odd sizes; framemd5 hashes on four schedulers; PNG sheets; 26 syntax spellings; 30 Native errors on two sources and two schedulers; refusals on both backends and the budget refusals.
