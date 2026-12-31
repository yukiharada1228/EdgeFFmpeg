# Video source filters: color, nullsrc, testsrc and rgbtestsrc

`color`, `nullsrc`, `testsrc` and `rgbtestsrc` are zero-input video sources. They run through the lavfi input device or in a `-filter_complex` graph with no `-i`:

```
ffmpeg -f lavfi -i testsrc=d=2 -f framemd5 out.md5
ffmpeg -f lavfi -i color=c=red@0.5:s=64x48:d=1 -pix_fmt rgba -f rawvideo out.rgba
ffmpeg -filter_complex rgbtestsrc=s=160x120:co=1 -frames:v 3 -f framecrc out.crc
```

They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vsrc_testsrc.c`. Provenance is in `packages/avfilter/NOTICE-VIDEO-SOURCES`.

| File | Role |
|---|---|
| `packages/avfilter/src/video-source/options.ts` | AVOption parsing (`opt.c`: image size, video rate, duration, rational, int, bool, color), `VideoSourceError` with the Native exit status, the shared option table |
| `packages/avfilter/src/video-source/source.ts` | `parseVideoSource`, the definition contract, the EOF frame count |
| `packages/avfilter/src/video-source/color.ts` | `color` options, formats and the `draw_once` fill through the pad port of `ff_draw_color`/`ff_fill_rectangle` |
| `packages/avfilter/src/video-source/nullsrc.ts` | `nullsrc` formats and its zero frames |
| `packages/avfilter/src/video-source/testsrc.ts` | `testsrc` options and `test_fill_picture` |
| `packages/avfilter/src/video-source/rgbtestsrc.ts` | `rgbtestsrc` options, formats and `rgbtest_put_pixel` |
| `packages/avformat/src/video-source-output.ts` | The lavfi / zero-input graph, format negotiation, the fftools output stages and the listings, dispatched from `createMediaBackend` before the audio sources |

## Shared options

Every source has `size`/`s` (image size, default `320x240`), `rate`/`r` (video rate, default `25`), `duration`/`d` (duration, `[-1, INT64_MAX]` µs, default `-1` = endless) and `sar` (rational, `[0, INT_MAX]`, default `1`). Positional values follow the AVOption order with aliases skipped: `color[=color:size:rate:duration:sar]`, `testsrc[=size:rate:duration:sar:decimals]`, `rgbtestsrc[=size:rate:duration:sar:complement]`, `nullsrc[=size:rate:duration:sar]`. The last value of a field wins.

- `size` goes through `av_parse_video_size` (abbreviations such as `qcif`, `vga`, `hd720`, or `WxH`). `none` (0x0) is accepted by `opt.c` but every source then fails configuration with EINVAL, so it is refused with status 234. Sizes failing `av_image_check_size` (`(w+128)*(h+128) >= INT_MAX/8`) fail with EINVAL. Sizes are not expressions upstream, and they are not here.
- `rate` goes through `av_parse_video_rate` (abbreviations, `N/D`, `N:D`, decimals, expressions; `av_d2q` bounds 1001000 then INT_MAX), so the result is reduced: `r=60/2` gives the time base `1/30`. Non-positive rates fail with EINVAL.
- The time base is `av_inv_q(rate)`, pts count frames from zero, and every frame has duration 1. `activate` ends the stream at the first pts whose `av_rescale_q(pts, time_base, AV_TIME_BASE_Q)` reaches the duration. This is the least `i` with `i·tb.num·10^6 + ⌊tb.den/2⌋ >= duration·tb.den`, so `d=0` gives no frames and `d=0.1` at `30000/1001` gives 3.
- `sar` follows `set_string_number`: a `%d/%d` (or `%d:%d`) pair that `write_number` accepts is stored unreduced (`sar=2/4` prints `#sar 0: 2/4`). Anything else is evaluated as an expression and stored as `{d, 1}` for integral results and through `double_to_rational` (`av_d2q` at 2^24, then INT_MAX) otherwise. `1/0` is out of range (ERANGE 222) and `0/0` is NaN (EINVAL 234). The SAR reaches the framecrc/framemd5/framehash `#sar` line after the rawvideo encoder's `av_image_check_sar` (`avcodec_open2`): a SAR whose scaled width (num < den) or height (num > den) truncates to zero is reset to `0/1`, so `color=s=8x8:sar=100` lists `#sar 0: 0/1` while `s=320x240:sar=100` keeps `100/1`.

Option errors keep the Native statuses: ERANGE 222, EINVAL 234, option not found 8, `enable=` ENOSYS 176. The messages follow `write_number` (`Value 18.000000 for parameter 'n' out of range [0 - 17]`). Generic context options (`threads`, `thread_type`, `extra_hw_frames`) and `color=random`/`bikeshed` (drawn from a random seed) are refused with status 1.

## color

`color`/`c` is an `av_parse_color` colour: names, `#RRGGBB[AA]` or `0xRRGGBB[AA]`, and `@alpha` suffixes (`0x` hex or a float in `[0, 1]`). `color_config_props` draws the colour once for the negotiated link (`draw_once`). `ff_draw_color` uses BT.601 (SMPTE 170M) coefficients and MPEG range for YUV, full range for gray and the bytes as given for RGB. `query_formats` is `ff_draw_supported_pixel_formats(0)`: 97 formats, `yuv420p` first, so `yuv420p` is the default pick. Frames are drawn in `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `nv12`, `rgb24`, `bgr24`, `rgba` and `bgra`, the formats certified by the pad port. Other members, for example `argb` or the high-bit-depth formats, are refused when negotiated directly. Through lavfi they are reached by conversion, as described below. Runtime commands (the `c` option through `sendcmd`/`zmq`) are refused: only single-source graphs are accepted.

## nullsrc

`nullsrc` has no `query_formats`, so every format negotiates, and an empty `fill_picture`. Natively, frames carry untouched `ff_get_video_buffer` pool memory. The pinned reference hands out freshly zeroed pages for them, at every size tested from 1x1 upward. The port therefore emits zero bytes, and only in byte-addressed formats without a palette: `yuv420p` (the default pick), `yuv422p`, `yuv444p`, `yuva420p`, `nv12`, `nv21`, `gray`, `rgb24`, `bgr24`, the 32-bit packed RGB family, `gbrp`, `ya8`, `gray16be`, `rgb48be`, `rgba64be` and the 16-bit packed RGB formats.

## testsrc

`decimals`/`n` is an int in `[0, 17]`. The only format is `rgb24`. `test_fill_picture` is ported line by line:

- The colour bars index `⌊8x/w⌋` through the `color_rest` accumulator. The circle inverts them where the incremental `quad` (`⌊w²/4⌋ + ⌊h²/4⌋ − r² + x² − xw + y² − yh`, int arithmetic) is negative.
- The sliding colour line sits at row `h·3/4`. Its start, `(256·nb_frame·tb.num/tb.den) % 1536`, is computed in **unsigned int** (`nb_frame` is unsigned, so the product wraps at 2^32; reproduced with `Math.imul`/`>>> 0`). It advances by `1536/w` plus the `rgrad` carry against 1536 and is copied over the next `h/8` rows.
- The seconds counter is drawn with 7-segment digits of `w/80` pixels when `h >= 13·seg`. It is skipped when `av_q2d(tb)·nb_frame·ff_exp10(decimals) >= INT_MAX`. Its value is `av_rescale_rnd(nb_frame·tb.num (unsigned int), 10^decimals, tb.den, AV_ROUND_ZERO)`, computed exactly in BigInt, and at most 8 digits are drawn right to left.

## rgbtestsrc

`complement`/`co` is a bool (`auto`, the true/false name lists case-insensitively, or a complete `strtol`; the empty string is 0; `[0, 1]`). The picture is drawn once: `c = 256·x/w`, three bands (R, G, B), or six with `complement` (R, GB, G, RB, B, RG), and alpha `c`. `rgbtest_pix_fmts` starts with `rgba`, which is the default pick. Frames are drawn in `rgba`, `argb`, `bgra`, `abgr`, `bgr24`, `rgb24` and `gbrp`. The packed 16-bit members (`rgb444`, `bgr444`, `rgb565`, `bgr565`, `rgb555`, `bgr555`) negotiate natively, but `rgbtest_config_props` then aborts the pinned reference with an `av_assert0` in `ff_fill_rgba_map`, so they are refused. The 9..16-bit members are refused too, because no frame storage exists for them here.

## Paths and output stages

- **`-f lavfi -i <source>`**: the device's buffersink accepts every format, so the source negotiates its first `query_formats` entry. The output filter graph then converts to `-pix_fmt` with swscale, through `convertVideoFrame`, the same conversion the rawvideo input path uses. For example, `color` gives `yuv420p` and is converted to `rgba` (`fe 00 00 ff` for red, not `ff 00 00 ff`), as natively. A leading `+` keeps the format only when it is the negotiated one and fails with EINVAL otherwise. A labeled output pad other than `out0` is refused. `-map 0`, `0:0`, `0:v` and `0:v:0` are accepted.
- **`-filter_complex <source>` with no `-i`**: the source negotiates directly against `-pix_fmt` (or every rawvideo format). A requested format the source offers is drawn in that format (`color ... -pix_fmt rgba` gives `ff 00 00 ff`). A format the source does not offer would make Native insert a scale filter after the source, and that is refused. Labels follow `map_manual`: an unlabeled output maps automatically, while a labeled one needs `-map [label]`, and a wrong or missing label fails with EINVAL.
- The encoder is rawvideo. Outputs are `-f rawvideo`, `framecrc`, `framemd5`, `framehash` (with `-hash`), `md5` (with `-hash`) and `null`. The listings write `ff_framehash_write_header`'s `#software` (unless `-bitexact`/`-fflags +bitexact`), `#tb` (the source time base), `#media_type`, `#codec_id`, `#dimensions` and `#sar` lines.
- `-t`/`-to` add `insert_trim`'s trim, whose duration is rounded to the time base and disabled when it rounds to zero, plus `check_recording_time` (`pts·tb >= recording time` stops). Together with `-frames`, these fix the output frame count before the output opens. A positive `-t` shorter than half a frame lets the first frame through. Endless sources without `-t`, `-to` or `-frames` are refused, because Native never ends.
- `-filter_threads`, `-filter_complex_threads` and `-cpuflags 0` are accepted. The sources are not sliced, and the scalar conversion profile follows `-cpuflags 0`.

Command forms Native rejects keep its EINVAL status 234 before any output: `-vn` on a lavfi output (its only stream is skipped, `Output file does not contain any stream`), `-map` with another file index or a specifier matching nothing (`0:a`, `0:1`, `0:v:1`), a reused or missing `[label]`, a graph without an unlabeled output or `-map`, and labeled outputs left unmapped (`Filter 'split' has output 1 (b) unconnected`; known filters after the source are resolved for their pad count only). `-vn` does not apply to `-filter_complex` outputs and is ignored there.

Refused before any output with status 1: `testsrc2`, `yuvtestsrc`, `smptebars`, `smptehdbars` and the other unported sources (named in the message); filters chained after or beside a source (`color,format=rgba`, `sendcmd`, ...); several sources or graphs; instance names; input options on the lavfi input; output `-ss`, `-r`, `-s`, `-vf`, `-aspect` and other output options; encoders other than rawvideo; stream copy (in `-filter_complex` it is Native's EINVAL); conversions `convertVideoFrame` does not implement (for example `yuyv422`); and frames beyond the buffer or resident budget. The timed/actor video backend refuses these commands (it requires rawvideo inputs). The linear and graph planners (`compileVideoFilterChain`, `compileVideoFilterGraph`) take input-fed graphs only and reject a source name.

## Evidence

`tests/differential/video-sources.test.ts` compares byte-for-byte against the pinned darwin-arm64 Native:

- framemd5, framecrc and framehash `#sar` headers for 21 descriptions whose SAR the encoder check keeps or resets, on both paths and through the lavfi scaler;
- framemd5, framecrc and rawvideo for 42 source descriptions through both paths, covering sizes from 1x1 to 640x480, odd sizes, NTSC and fractional rates, sub-frame durations, SAR forms, decimals and complement;
- direct negotiation of every rendered format in `-filter_complex`;
- lavfi conversions to 15 output formats, including `pal8`, `rgb8` and `monow`;
- `-t`, `-to` and `-frames` on bounded and endless sources, including the zero-tick trim;
- md5, framehash and `-hash` digests, bitexact listings, labels and maps, and quoted graph options;
- testsrc counters with an unsigned-wrapping `nb_frame·tb.num`, and the null muxer;
- the CLI launcher;
- Native exit statuses for 56 rejected descriptions, including the `-vn`, `-map` and unconnected-label forms, and status 1 with no output for the unported forms.

`tests/unit/video-sources.test.ts` restates the following independently:

- the option parsing;
- the EOF frame count and the output frame selection, against brute-force loops;
- testsrc in closed form (the bars and circle formula, the gradient start and carry, with each digit decoded back from its segment pixels);
- rgbtestsrc's bands;
- the BT.601 values of `color`;
- the zero nullsrc frames.
