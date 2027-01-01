# palettegen and paletteuse

The two-pass GIF palette workflow of Native `libavfilter/vf_palettegen.c` and `libavfilter/vf_paletteuse.c`
(with `palette.c`, `framesync.c` and `libavutil/qsort.h`) at the pinned commit `946fcce07b6d`:

```sh
# pass 1: one 16x16 RGB32 palette for the stream (timed backend)
-f rawvideo -pixel_format rgb24 -video_size 320x240 -framerate 25 -i /in.raw -vf palettegen -f rawvideo /palette.raw
# pass 2: PAL8 frames with that palette (media backend, multi-input path)
-f rawvideo -pixel_format rgb24 -video_size 320x240 -i /in.raw \
  -f rawvideo -pixel_format bgra -video_size 16x16 -i /palette.raw \
  -lavfi '[0:v][1:v]paletteuse=dither=bayer:bayer_scale=3' /out.gif
```

Provenance: `packages/avfilter/NOTICE-PALETTE`. Kernels: `packages/avfilter/src/video-palette.ts`
(`PaletteGenerator`, `PaletteUser`, the OkLab conversions); sorts: `src/palette-sort.ts`; options:
`src/video-ops/palette-options.ts`; descriptors: `src/video-ops/palettegen.ts` and `src/video-ops/paletteuse.ts`;
synchronization: `framesyncFrames` in `src/frame-sync.ts`.

## palettegen

| Option | Value | Default |
|---|---|---|
| `max_colors` | int 2 to 256 | 256 |
| `reserve_transparent` | boolean | 1 |
| `transparency_color` | colour (`av_parse_color`) | `lime` |
| `stats_mode` | `full`, `diff`, `single` or 0 to 2 | `full` |

Positional values follow this AVOption order. Native statuses are kept before any output opens: 222 out of range,
234 invalid values and init's `max_colors=2 is only allowed without reserving a transparent color slot`, 8 unknown
options, 176 `enable=`. Random colours, expressions beyond literals and constants, quoting, option files and the
generic thread options are refused (exit 1).

- The input negotiates `bgra` (`AV_PIX_FMT_RGB32` on little-endian), the output is one 16x16 `bgra` frame with a
  1:1 aspect and the input link clock.
- Colours (all 32 bits, alpha included) are counted in a 2^15-bucket hash keyed by `ff_lowbias32`. `diff` counts
  the previous frame's pixels where the frames differ, exactly as the C passes `f1 = prev_frame`.
- The median cut runs on integer OkLab values (`cbrt01_int` with two Halley iterations, `div_round64`). Box
  statistics are int64 in Native; they are computed exactly (BigInt when a product could leave 2^53).
- Boxes are sorted by their major axis with `qsort(3)`. Two colours that differ only in alpha have the same OkLab
  value (no two opaque RGB colours collide; all 2^24 were checked), so the C library's handling of ties matters.
  `libcQsort` restates the reference host's qsort (Apple Libc's FreeBSD introsort: insertion sort up to 7
  elements, pseudomedian of nine above 40, the bounded insertion sort after a pass without swaps, whose abandoned
  attempt keeps the partition bounds computed before it, and the heapsort fallback at depth `2*(fls(n)-1)`). It was
  checked against the host's qsort and heapsort permutations on 576 tie-heavy, sorted and nearly sorted arrays.
- The palette is sorted by colour, padded with the last colour, and `reserve_transparent` writes
  `AV_RB32(transparency_color) >> 8` (alpha 0) at index 255. `lavfi.color_quant_ratio` is set as `"%f"`.
- `single` gives one palette per frame with that frame's pts; `full` and `diff` give one palette with pts 0 at EOF.
  Palette frames have duration 0; the input EOF status passes through.

palettegen consumes its whole input before it outputs anything. It is a `rate` operator (chain-only) on the
actor and timed paths: `createTimedVideoBackend` with declared rawvideo input, `-vf` or simple `-filter_complex`
chains and rawvideo/framecrc outputs, on every scheduler. The registry now allows `geometry`/`timedGeometry` on
rate operators, and rate converters receive `video(frame)` to read pushed pixels (the actors pass the lease's
frame, the timed executor the event's frame).

`createMediaBackend` refuses palettegen before any input opens (`palettegen is implemented only on the timed video
backend with declared rawvideo input`), as it does every chain-only operator. This also refuses the one-pass
`split[a][b];[b]palettegen[p];[a][p]paletteuse` graph and `-vf palettegen palette.png`.

## paletteuse

| Option | Value | Default |
|---|---|---|
| `dither` | `bayer`, `heckbert`, `floyd_steinberg`, `sierra2`, `sierra2_4a`, `sierra3`, `burkes`, `atkinson` or 0 to 8 (0 is none) | `sierra2_4a` |
| `bayer_scale` | int 0 to 5 | 2 |
| `diff_mode` | `rectangle` or 0 to 1 | 0 |
| `new` | boolean | 0 |
| `alpha_threshold` | int 0 to 255 | 128 |

`debug_kdtree` (a Graphviz file) is refused. Statuses follow palettegen. The palette link must have exactly 256
pixels (`Palette input must contain exactly 256 pixels. Specified input has WxH=N pixels`, 234).

- Both inputs negotiate `bgra` and the output `pal8`; the descriptor declares per-pad lists (`padFormats`) and the
  frame-graph negotiator gives such operators one format group per pad. A `pal8` link an operator declares is
  carried as indexed frames (index plane and 1024-byte BGRA palette plane) to the sink or a converter.
- `load_colormap` is kept as written, including its quirks: the transparent entry is swapped to index 255, the
  palette is sorted by RGB with `qsort(3)` (the output palette is the sorted one), yet `color_get` still returns the
  transparency index from before the sort. Duplicates and transparent entries are left out of the tree, which is
  built from `AV_QSORT` medians (`avQsort`, the macro's element moves). A palette with no opaque colour would make
  Native search a zeroed node forever; it is refused when the palette frame arrives, i.e. at runtime after the
  output has opened (the output is aborted and the CLI exits 1, where Native never returns).
- The nearest colour is the recursive KD search with the alpha-threshold distance, cached per colour. Error
  diffusion modifies the input copy in place with C truncating division; `bayer` adds the `dither_value` matrix.
- `diff_mode=rectangle` copies the rows and columns that did not change from the previous output and processes
  the remaining rectangle only; the previous input is kept undithered, as `ff_inlink_make_frame_writable` does.
- `new=0` loads the first palette frame only; `new=1` resets the palette, tree and cache for every palette frame.

Synchronization is the framesync.c state machine with `ff_framesync_init_dualinput` and the paletteuse overrides:
main input sync level 2 (EXT_STOP before, EXT_INFINITY after), palette sync level 1 with EXT_INFINITY on both sides
and repeatlast. A single palette applies to every main frame, including those before its own timestamp. While the
main input runs, palette frames only replace the current palette; palette frames after the main input ends raise
the palette to the sync level and repeat the last main frame (which `get_frame` kept because the palette had no
next frame queued). The output keeps the main link's time base, frame rate and frame properties (`primaryClock`);
its pts is the framesync pts (gcd time base) rescaled into the main time base. A palette input that ends without a
frame fails at runtime after the output has opened (Native `AVERROR_BUG`, exit 190; here the output is aborted and
the CLI exits 1).

paletteuse is a `join` on the graph path (`compileMultiInputVideoFilterGraph`, one stateful instance per plan) and
the stream path (`createReplayVideoExecution`, the multi-input CLI of `createMediaBackend`). The multi-input CLI now
also writes `framemd5` (hashenc.c, md5) and `gif` (the existing encoder and muxer; the encoder format follows
pick_format, so PAL8 passes through), and binds unlabeled graph outputs to the first output file. The actor and
timed paths reject paletteuse. Palette inputs must be declared rawvideo (a PNG palette is refused by the
multi-input path), and GIF output from a single-input `-filter_complex` graph stays refused.

Filter option failures on the multi-input CLI now keep Native's status and diagnostic (they were exit 1).

## Evidence

- `tests/unit/video-palette.test.ts`: an independent BigInt restatement of `palette.c` (tables regenerated from
  their formulas) over 6000 colours and 3000 arbitrary Lab points, lowbias32, recorded host qsort/heapsort
  permutations and sortedness, a direct median-cut restatement on opaque inputs (no ties), diff and single modes,
  brute-force nearest colours, the transparency-index quirk, option parsing with statuses, framesync traces and the
  descriptors.
- `tests/differential/palette.test.ts` against the pinned reference: 96 palettegen and 384 paletteuse kernel cases
  (noise, gradients, 13 colours, alpha noise; generated and random palettes with repeated, translucent and
  transparent entries); 120 timed-backend palettegen commands (rgb24, yuv420p, bgra, gray and rgba sources; producer
  and pull schedulers; rawvideo and framecrc; default and passthrough timing); 102 multi-input paletteuse commands
  in rawvideo, framecrc, framemd5 and gif (palette streams with `new`, other palette rates, swapped pad order,
  `-pix_fmt rgb24` after the PAL8 link); 4 palette-after-EOF commands; 18 replay and batch API runs; 21 option
  failures and refusals with no output opened.

All cases were run on macOS arm64 against the pinned reference. No workerd, Linux reference or production
Cloudflare evidence; both capabilities stay `partial`.
