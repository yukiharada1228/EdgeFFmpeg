# 10/16-bit planar YUV and gray pixel formats

Seven little-endian high bit depth layouts have frame storage: `yuv420p10le`, `yuv422p10le`, `yuv444p10le`, `yuv420p16le`, `gray10le`, `gray16le` and `p010le`. They run through declared rawvideo demuxing and muxing, the rawvideo encoder and stream copy, framecrc/framemd5 hashing, yuv4mpegpipe input and output, the linear filter chain (`null`, `copy`, `format`, `hflip`, `vflip`, `crop`) and the unscaled swscale conversions below. The reference is pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`); provenance is in `packages/swscale/NOTICE-HIGH-DEPTH`, the converter is `packages/swscale/src/high-depth.ts`.

## Layouts

`pixelLayout` stores every sample in two bytes, low byte first, tight rows. Chroma width and height round up independently (`AV_CEIL_RSHIFT`). `p010le` has a luma plane and one interleaved U/V plane of `ceil(w/2) x ceil(h/2)` pairs (four bytes per pair); its ten significant bits sit in the high bits (pixdesc shift 6). Rawvideo input may carry any 16-bit word, including values above the nominal depth; nothing masks them, and the converters reproduce Native's handling of such samples.

## Container paths

- Declared rawvideo input (`-f rawvideo -pix_fmt <format> -s WxH`) to rawvideo (encode or `-c copy`), framecrc and framemd5 (with or without `-bitexact`), with the existing time selection, frame limits and output rate options. framemd5 is now enabled for the declared rawvideo route in general (hashenc.c's listing is the framecrc listing with MD5 rows).
- yuv4mpegpipe output: `C420p10 XYSCSS=420P10`, `C422p10`, `C444p10`, `C420p16 XYSCSS=420P16`, `Cmono10`, `Cmono16`; like Native they need `-strict -1` and otherwise fail with exit 234 before any output. `p010le` has no YUV4MPEG tag (Native refuses it too).
- yuv4mpegpipe input of the six tagged layouts: decode to rawvideo/framemd5, stream copy, conversion to eight bits and re-muxing. Full-range (`XCOLORRANGE=FULL`) high bit depth inputs are refused when filtered or converted, because Native's full-range luma takes the non-shift-only branch.

## Encoders

Besides rawvideo (and wrapped_avframe for yuv4mpegpipe), these encoders take the layouts through the converter below. Every case was probed against the pinned binary and the claims here are tested:

- mpeg1video and mpeg2video (raw `.m1v`/`.m2v`, MPEG-TS and Matroska): `yuv420p10le`, `yuv420p16le` and `p010le` are converted to the encoder's `yuv420p` (pick_format) and encoded byte-exact. `yuv422p10le` would be encoded by mpeg2video as `yuv422p` (only 4:2:0 is implemented). `yuv444p10le`, `gray10le` and `gray16le` need conversions that are not implemented. All three are refused before output.
- BMP: `gray10le` and `gray16le` pick `gray` (planarCopyWrapper) and are encoded byte-exact. The YUV and P010 layouts pick `bgr24`. High bit depth YUV to RGB is not implemented, so they are refused before output. Before this fix the encoder opened the output and then failed.
- GIF: `gray10le` and `gray16le` are encoded byte-exact; the YUV and P010 layouts are refused before output.
- pgmyuv picks `yuv420p16be` for every high bit depth input. That layout has no storage here, so pgmyuv is refused before output.
- Refused before output: ppm, pgm, pam, pbm, qoi and mjpeg (their picks need conversions that are not implemented), FFV1 (high bit depth is still unimplemented), and Matroska and AVI rawvideo (Native stores these layouts differently). PNG was not probed, because that needs a configured zlib module.

## Unscaled conversions

Conversions run at unchanged geometry only, through the converter `ff_get_unscaled_swscale` selects (legacy swscale; the new ops backend needs `SWS_UNSTABLE`):

| Pair | Native path | Arithmetic |
|---|---|---|
| 8-bit ↔ 10/16-bit planar YUV of equal subsampling (`yuv420p`↔`yuv420p10le`/`yuv420p16le`, `yuv422p`↔`yuv422p10le`, `yuv444p`↔`yuv444p10le`) and `yuv420p10le`↔`yuv420p16le` | `planarCopyWrapper` | up: `COPY816` `v << (d-8)`, `COPY_UP` `v << s` (grouped four samples per `uint64_t` on this `HAVE_FAST_64BIT` build, so bits of out-of-range samples carry into the next sample of the group); down: `DITHER_COPY` shift-only `t = (v + dithers[s-1][y&7][x&7]) >> s; t - (t >> d)` truncated to the destination word |
| `gray`↔`gray10le`↔`gray16le` | `planarCopyWrapper` | gray links are full range (`sanitize_fmt`), so luma is not shift-only: bit replication `(v << s) | (v >> (2·src-dst))` up, `(v - (v >> d) + dither) >> s` down |
| `yuv420p10le`/`yuv420p16le` → `p010le` | `planarToP01xWrapper` | `v << (16 - depth)` truncated to 16 bits |
| `yuv420p` → `p010le` | `planar8ToP01xleWrapper` | `v << 8` |
| `p010le` → `yuv420p10le`/`yuv420p16le`/`yuv420p` | generic scaler with unscaled one-tap filters | `v = raw >> 6`; `yuv2plane1_10` gives `v`, `yuv2plane1_16` gives `v << 6`, `yuv2plane1_8` gives `min(255, (32v + ff_dither_8x8_128[row&7][(x+off)&7]) >> 7)` with U offset 0, V offset 3 and the chroma row index |

Full-range YUV sources convert too. Decoded MJPEG produces `yuvj420p`/`yuvj422p`/`yuvj444p`, stored as planar YUV with `color_range` JPEG. The rawvideo, framecrc/framemd5 and yuv4mpegpipe consumers accept either range, so the output link keeps the JPEG range (`range:pc` on both sides of `auto_scale`). With `src_range == dst_range`, `sws_init_context` still calls `ff_get_unscaled_swscale`. `planarCopyWrapper` then has `src_range` set, so luma is not shift-only and takes the gray arithmetic above: bit replication up, non-shift-only `DITHER_COPY` down. Chroma stays shift-only. The P01x wrappers and the identity scaler have no range-dependent arithmetic at equal ranges. A `yuvj` frame leaves the converter with `colorRange` 2 in its metadata. Consumers that force limited range (the mpeg1video/mpeg2video `color_ranges`) already refuse `yuvj` input before output. Full-range YUV4MPEG (`XCOLORRANGE=FULL`) high bit depth input is still refused at plan time when it is filtered or converted.

Dithering uses the destination row. Native restarts the dither row per slice, but `dst_slice_align` (`8 << chrDstVSubSample` when dithering) aligns every slice start, so the index equals the absolute row; tests pin this by comparing `-filter_threads 1`, `3` and `8` on tall frames.

Refused before any output is opened: any size change at high bit depth (`-s`, `scale=W:H`), big-endian layouts and other depths (9/12/14-bit and `p016`, which have no storage), conversions between gray and YUV (their ranges differ, so Native leaves the unscaled path), chroma subsampling changes, semi-planar targets other than `p010le`, RGB targets, filtered or converted full-range YUV4MPEG high bit depth input, and the P01x converters at odd widths (Native writes only `src_w / 2` chroma pairs and leaves the last column of the pool buffer unwritten).

## Filter negotiation

The shared negotiation table treats the seven layouts as frame storage, but only `null`, `copy`, `format`, `hflip`, `vflip`, `crop` and `scale` (unscaled conversion) may consume a high bit depth link. Any other operator whose input negotiates one is refused with `Video filter <name> input negotiates <format>, which is not implemented`. A scaler converting *from* high bit depth may feed only those operators or the output: other operators declare just their eight-bit executable subset here, where Native lists (and would keep) the high bit depth format, so the auto-inserted conversion would silently differ; those chains are refused with `... negotiates a conversion from <format> ...`. `format` without `pix_fmts` now also lists the high bit depth layouts (Native sets no list at all). `crop` offsets use the per-plane byte step (`max_step`: two bytes, four for p010 chroma pairs), with `exact=1` odd offsets reproduced at byte granularity like Native's pointer arithmetic.

The frame-graph (`-filter_complex`), replay stream, activation and timed planners keep their executable table, so high bit depth links are refused there before output.

## Evidence

`tests/differential/high-depth-formats.test.ts` compares complete outputs with the pinned Native binary: 315 identity commands (seven formats, five sizes, nine rawvideo/copy/framecrc/framemd5/time/rate variants), 642 conversion commands (p010le targets at even widths only) (22 pairs, five sizes, in-range and out-of-range samples, `-pix_fmt`, `-vf format` and `null,format,hflip` chains), 72 slice-threading commands, 140 filter chains on the CLI and the plan API, 22 padded-stride API conversions, 100 yuv4mpegpipe commands (output with and without `-strict -1`, input, copy, conversion, round trip) 17 refusals checked to open no output, 55 decoded full-range JPEG commands (`yuvj420p`/`yuvj422p`/`yuvj444p` at three sizes into the 10/16-bit and P010 layouts and back, with `-filter_threads 3` on the tall frame), 48 mpeg1video/mpeg2video encodes (raw, MPEG-TS, Matroska) from `yuv420p10le`/`yuv420p16le`/`p010le`, 16 gray BMP/GIF encodes, and 17 BMP/pgmyuv refusals checked to open no output while Native succeeds. `tests/unit/high-depth-formats.test.ts` restates every conversion independently (BigInt for the grouped shift), checks layouts, refusals, budgets, cancellation and the negotiation allowlist. A separate restatement covers full-range sources, both `yuvj` names and `colorRange` 2. `tests/differential/video-negotiation.test.ts` checks the allowlist on its own against Native's showinfo picks: 586 cases where Native picks a 10/16-bit format, 451 run and 135 refused by name (62 of them in the conversion form). This is needed because the table-wide test in that file still fails on the base commit at its first `rgb0|bgr0|0rgb` case, which stops it before any high bit depth pick.

Not covered: the Workers suite was not run for this item; the Linux reference was not exercised; YUV → RGB at high bit depth, scaling, and every other high bit depth layout remain unimplemented.
