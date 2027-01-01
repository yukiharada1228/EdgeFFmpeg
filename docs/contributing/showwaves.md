# showwaves and showwavespic

`showwaves` turns audio into a video of its waveform. `showwavespic` draws the whole input as one picture. Both take audio in and give video out, so they run in a `-filter_complex` (or `-lavfi`) graph fed by an audio input:

```
ffmpeg -i in.wav -filter_complex showwavespic=s=640x120 -frames:v 1 out.png
ffmpeg -i in.wav -filter_complex "showwaves=s=320x80:mode=line" -f rawvideo out.rgba
ffmpeg -i in.wav -filter_complex "[0:a]showwaves=s=320x80:mode=p2p[v]" -map "[v]" -f framemd5 out.md5
```

They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/avf_showwaves.c`. Provenance is in `packages/avfilter/NOTICE-SHOWWAVES`.

| File | Role |
|---|---|
| `packages/avfilter/src/showwaves.ts` | Options, `config_output`, the amplitude mappings, the drawing kernels, the streaming `showwaves` filter and the `showwavespic` picture |
| `packages/avfilter/src/showwaves-cbrt.ts` | The host's `cbrt` over the int16 magnitudes |
| `packages/avfilter/src/video-source/options.ts` | The shared AVOption parser. It gains string options and the unit constants of int options (`av_opt_find`, then the expression constants) |
| `packages/avformat/src/showwaves-output.ts` | The CLI path: input, s16 conversion, negotiation, sync and the output muxers, dispatched first from `createMediaBackend` |

## Options

`showwaves[=size:mode:n:rate:split_channels:colors:scale:draw]` and `showwavespic[=size:split_channels:colors:scale:draw:filter]`. Positional values follow that order. Aliases (`s`, `r`) are skipped.

| Option | Type | Default | Notes |
|---|---|---|---|
| `size`, `s` | image size | `600x240` | `none` (0x0) fails configuration with EINVAL |
| `mode` | int, unit constants | `point` | `point`, `line`, `p2p`, `cline`. `showwaves` only. `showwavespic` always draws `cline` |
| `n` | rational `[0, INT_MAX]` | `0` | Samples per column. 0 derives it from the rate. `showwaves` only |
| `rate`, `r` | video rate | `25` | `showwaves` only |
| `split_channels` | bool | `0` | One band of `h / channels` rows per channel |
| `colors` | string | `red\|green\|blue\|yellow\|orange\|lime\|pink\|magenta\|brown` | One token per channel, split on spaces and `\|` |
| `scale` | int, unit constants | `lin` | `lin`, `log`, `sqrt`, `cbrt` |
| `draw` | int, unit constants | `scale` | `scale` (additive, scaled colour) or `full` (the colour itself) |
| `filter` | int, unit constants | `average` | `average` or `peak` per column. `showwavespic` only |

Int options accept a unit constant named exactly (`mode=p2p`) or an expression over the unit constants and `default`, `max`, `min`, `none`, `all` (`mode=line*2` is `p2p`). Errors keep opt.c's messages and Native's statuses: out of range is ERANGE 222, unparsable is EINVAL 234, an unknown option is 8, and `enable=` is 176.

## config_output

- **Rate and n.** `showwavespic` sets `n = 1/1` and a `1/1` frame rate. Otherwise, when `n` is 0 (or has a zero term), `n = av_mul_q((sample_rate, w), 1/rate)` and the frame rate is `rate`. An explicit `n` gives the frame rate `av_div_q((sample_rate, w), n)`. Both go through `av_reduce` at INT_MAX (`reduceBoundedRational`). The output time base is the inverse of the frame rate.
- **History.** `history_nb_samples = av_rescale(w * channels * 2, n.num, n.den)` int16 entries. A result of 0 or less fails with EINVAL, as natively (for example `n=0.001`).
- **Colour.** `x = (n.den * 255) / ((split_channels ? 1 : channels) * n.num)` in int, stored in a `uint8_t`, so it wraps past 255 (`n=1/2` gives 254). With `draw=full`, `x = 255`. In rgba, each channel's colour is its `av_strtok` token parsed with `av_parse_color`, and `fg = colour * x / 255.` is truncated to `uint8_t`. A channel without a token reuses the previous colour, or white for the first channel. `av_parse_color`'s return value is ignored, so its partial writes stay: alpha is reset to 255 first, a bad colour part keeps the previous RGB, and a bad alpha suffix keeps what the colour part wrote: its RGB, plus the alpha byte of an 8-digit hex colour (`parseutils.c` writes `rgba_color[3]` before it checks the tail). `nonsense|cyan@2` gives white, then opaque cyan; `0xff000080@xyz` keeps alpha 0x80. In gray, `fg = x`.

## Amplitude mappings

`point`, `line` and `p2p` use `get_*_h`, a row. `cline` and `showwavespic` use `get_*_h2`, a centred height. `hh = height / 2` in int.

- `lin`: `hh - av_rescale(sample, hh, 32767)` and `av_rescale(|sample|, height, 32767)`, with AV_ROUND_NEAR_INF.
- `log`, `sqrt`, `cbrt`: `hh - FFSIGN(sample) * (f(|s|) * hh / f(max))` and `f(|s|) * height / f(max)`, truncated toward zero. `f` is `log10(1 + |s|)` (`max` = 32767), `sqrt` or `cbrt`. `avf_showwaves.o` folds `log10(32768)` (`0x40120fd21b95825f`) and `sqrt(32767)` (`0x4066a087c5d584f3`) and calls `cbrt(32767)` at run time. It evaluates the subtraction as `fmadd(-FFSIGN, X, hh)`. That product is exact, so one IEEE addition reproduces it.
- `log10` is `darwinLog10`, which matches the host on every argument here (V8's `Math.log10` differs on 767 of them). The host's `cbrt` is not correctly rounded. It returns the double above the correctly rounded root at 2,829 integers in 0..32768 and the one below at 51. `darwinCbrtInteger` rebuilds the correctly rounded roots exactly (BigInt midpoint tests) and applies those two lists. `tools/libm-probe/darwin-showwaves.c` records both functions over the whole domain. `tests/fixtures/darwin-libm/showwaves.json` keeps every deviating `cbrt` argument, every argument where V8's `log10` disagrees, and a regular sample of the rest.

## Drawing

Pictures start zeroed (`alloc_out_frame`'s memset). The kernels are ported one by one:

- `point`: one pixel at `h` when `0 <= h < height`.
- `line`: rows from `height / 2` to `av_clip(h, 0, height - 1)`, end excluded, after swapping the bounds if needed.
- `p2p`: the pixel, then the rows strictly between the previous row and `h`. A previous row of 0 counts as no previous row (`*prev_y &&`). The previous row is stored even when `h` is out of range, and it is reset to 0 after every picture.
- `cline`: `h` rows from `(height - h) / 2`.

rgba `draw=scale` and every gray kernel add the colour with `uint8_t` wrap. rgba `draw=full` writes the four bytes. `split_channels` offsets channel `ch` by `ch * (h / channels)` rows.

## showwaves

`activate` asks `ff_inlink_consume_samples` for exactly `nb = (q.num + q.den/2) / q.den` samples, where `q = q_prev + w·n`, then keeps `q - nb`. At EOF a shorter last chunk is taken. Input frame boundaries therefore do not matter, and the chunk pts is the count of samples consumed so far. Each chunk:

1. is appended to the `history_nb_samples` ring;
2. is drawn from the oldest entry onward: for `i` up to `history_nb_samples`, every channel draws one entry, then `c += 1/n`. When `c >= 1`, `c` resets to 0 (it is not decremented) and the column advances. The loop stops when the column reaches `w`. `c` carries over to the next picture. While below 1 it equals `count · n.den / n.num` exactly, so the port counts additions.
3. becomes one picture with pts `av_rescale_q(pts + history_nb_samples - i - 1, 1/sample_rate, 1/frame_rate)` and duration 1.

## showwavespic

Native queues every input frame and draws at EOF. The port needs the total sample count first, so the CLI makes a counting pass and then draws as the samples arrive. Each column takes `total / w` samples, and the last column also takes the remainder. It sums `|sample|` per channel (or takes the peak), divides by the column's sample count in int64 (the peak is not divided), and truncates to `int16_t` (a peak of 32768 becomes -32768, whose magnitude maps the same). It then draws `cline`. With fewer samples than columns, Native logs `Too few samples` and sends no picture. With no samples, there is no picture either. The pts is 0 in `1/1`.

## CLI path

- **Graph and input.** The graph has exactly one `showwaves`/`showwavespic` node. Its input pad is unlabeled or `[0]`, `[0:a]`, `[0:a:0]` or `[0:0]`, fed by one WAV, raw PCM or FLAC input (`openAudioGraphInput`). `[0:v]` fails like Native (EINVAL, `matches no streams`).
- **s16 conversion.** `query_formats` takes s16 only, and Native auto-inserts a conversion for other formats. u8 and s32, packed or planar, convert exactly. Float input needs `-cpuflags 0`, where the scalar conversion matches (the NEON `flt`→`s16` kernel can round halfway values differently).
- **Stream binding.** Without `-map`, the unlabeled graph output is the output's stream. `-map [label]` binds a labeled output, and an unbound label leaves no stream (EINVAL). framecrc and framemd5 have a default audio codec. Without `-map` or `-an`, Native therefore also maps the input's audio stream. An unlabeled input pad then finds no unused audio stream (EINVAL, as Native reports). A labeled pad is refused, because the interleaved audio rows are not implemented.
- **Pixel format.** Native keeps rgba whenever the encoder takes it, draws gray8 only when the target is exactly gray, and otherwise converts the rgba picture with the auto-inserted scaler (`convertVideoFrame`). The scaler is a filter, so it runs once per filtered picture ahead of the encoder sync, and for the dithered low-colour targets (pal8, rgb8, bgr8, rgb4_byte, bgr4_byte) one error-diffusion state is carried across the run, as the one `SwsContext` does; a fresh state per picture differs from the second picture on. rawvideo without `-pix_fmt` is rgba. `-pix_fmt gray` draws gray8. `-pix_fmt yuv420p`, `rgb24`, `bgra` and so on convert from rgba. BMP converts rgba to bgra even though the bmp encoder also takes gray8. A leading `+` that would need the scaler fails with EINVAL.
- **Timing.** `fps_mode` auto is cfr for rawvideo, image2 and image2pipe (no input stream, so not vscfr) and vfr for framecrc and framemd5. The encoder time base is `1/frame_rate`. `video_sync_process` runs through `createVideoEncoderSync`: cfr duplicates the first picture when its pts is 1, as the default 25 fps showwaves output does, and repeats pictures at EOF.
- **Outputs.** rawvideo, framecrc and framemd5 use the rawvideo encoder and `writeVideoListing`, with `#sar 1/1`. An image2 `.bmp`/`.png` output holds one picture. Several pictures need `-update 1`, which keeps the last one. Otherwise the output is refused, because Native fails after writing the first image. image2pipe takes `-c:v bmp` or `-c:v png`. With no picture, rawvideo is empty, framemd5 lists only its header, and image2 writes no file, as natively.
- **PNG.** The pinned ffmpeg has no png encoder (`Default encoder for format image2 (codec png) is probably disabled`). The pinned PNG encoder reference has no showwaves. PNG output therefore follows the project's PNG-capable profile: the picture is encoded by `encodePng` with SAR 1:1 (a pHYs chunk). The differential test checks it against the PNG encoder reference run on Native's rawvideo picture with `-aspect w:h`.
- **Budget.** The planning pass runs the whole graph first, so the sample count, the picture count and every refusal are known before the output opens. Pictures, the history ring and queued samples are checked against the buffer and resident budgets.

## Refused forms

All of these are refused with status 1 before any output: filters before, after or beside the node; several inputs, outputs or graphs; labeled pads whose framecrc/framemd5 output would also carry audio; `colors=random`/`bikeshed`; `w · n < 1` (Native would ask for 0 samples); channel heights below 1 row or above 16383 rows (Native's `line`/`cline` drawing then leaves the channel band or the picture); `n` terms whose colour scale or `w · channels · 2` overflow int; more than 64 channels; float input without `-cpuflags 0`; image2 patterns, or several pictures without `-update 1`; output time options and other output options; instance names; generic options (`threads`); quoting; pixel formats without a layout here (`gray16le`, `rgba64le`); encoders other than rawvideo, png and bmp. A `-af`/`-vf` beside the graph is refused. The linear, graph, audio chain and timed paths do not know these filters and refuse them. These filters have no timeline and no runtime commands.

## Evidence

`tests/differential/showwaves.test.ts` compares the port byte for byte with the pinned darwin-arm64 reference:

- library pictures (`showwavespic`) and library frames and pts (`showwaves`, against framemd5) for 9 option sets each, on mono 44.1 kHz, stereo, clipped 48 kHz and three-channel 22.05 kHz inputs, in rgba and gray;
- CLI rawvideo (cfr), framecrc and framemd5 (vfr), with labels and `-map`;
- 10 target pixel formats, `-frames:v 0/1/3`, `-lavfi`, `[0]` and `[0:0]` labels, and `+gray`;
- u8 and s32 inputs, and f32 input under `-cpuflags 0`;
- short and empty inputs on rawvideo, framemd5 and image2;
- BMP in four pixel formats, image2pipe and `-update 1`;
- the dithered low-colour targets over several pictures (rawvideo, framemd5, BMP image2pipe and `-update 1`);
- invalid `@alpha` tails on hex and named colours;
- PNG against the PNG encoder reference in rgba, gray and rgb24;
- 17 Native error statuses, with nothing opened;
- 16 refusals;
- refusal on the other paths;
- the CLI launcher.

`tests/unit/showwaves.test.ts` checks the libm reproductions against the fixture and the amplitude mappings against a naive restatement. It also covers the option parsing and statuses, and `config_output`'s n, frame rate, history, colour scale and `av_parse_color` partial writes. A deliberately naive restatement of both filters uses exact fractions for `c`, `q`, `n` and the frame rate, round-half-away `av_rescale` and per-pixel drawing. It is compared with the port over 12 option sets in rgba and gray at six input lengths. Budget and misuse refusals are covered too.

The linux-x64 reference, workerd and production Cloudflare were not run. The float conversion without `-cpuflags 0` (the NEON kernel) and the interleaved audio rows of framecrc/framemd5 without `-an` are not implemented.
