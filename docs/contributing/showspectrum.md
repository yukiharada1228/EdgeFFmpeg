# showspectrum and showspectrumpic

`showspectrum` turns audio into a video of its spectrum, one column per FFT. `showspectrumpic` draws the whole input as one picture, with a legend by default. Both take audio in and give video out, so they run in a `-filter_complex` (or `-lavfi`) graph fed by an audio input:

```
ffmpeg -i in.wav -filter_complex showspectrumpic=s=1024x512 out.png
ffmpeg -i in.wav -filter_complex "showspectrum=s=320x256:slide=scroll:color=rainbow" -f rawvideo out.yuv
ffmpeg -i in.wav -filter_complex "[0:a]showspectrum=s=128x128:legend=1[v]" -map "[v]" -f framemd5 out.md5
```

They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/avf_showspectrum.c` and `libavfilter/window_func.h`. Provenance is in `packages/avfilter/NOTICE-SHOWSPECTRUM`.

| File | Role |
|---|---|
| `packages/avfilter/src/showspectrum.ts` | Options, `config_output`, the window tables, `run_channel_fft` (and its zoom branch), magnitudes and phases, `get_scale`, `color_range`, `pick_color`, the plot and slide logic, `draw_legend`, the streaming `showspectrum` filter and the `showspectrumpic` picture |
| `packages/avfilter/src/showspectrum-libm.ts` | The host's `expf`, `exp2f`, `log10f`, `log2f`, `powf`, `sinf`, `cosf`, `__sincosf_stret`, `atan2f` and `hypotf` |
| `packages/avfilter/src/showspectrum-libm-tables.ts` | Their constants and tables, read from the host's libsystem_m |
| `packages/avfilter/src/showspectrum-font.ts` | The 8x8 CGA font of `libavutil/xga_font_data.c` that `drawtext` uses |
| `packages/avfilter/src/audio/darwin-libm.ts` | Gains `darwinCos`, the host's binary64 `cos()` that `window_func.h` calls |
| `packages/avfilter/src/video-source/options.ts` | The shared AVOption parser. It gains `AV_OPT_TYPE_FLOAT` (an expression, range-checked in double, stored as binary32) |
| `packages/avformat/src/showspectrum-output.ts` | The CLI path: input, fltp conversion, negotiation, sync and the output muxers, dispatched from `createMediaBackend` |

## Options

Both filters take `size`/`s`, `mode` (`combined`, `separate`), `color` (`channel`, `intensity`, `rainbow`, `moreland`, `nebulae`, `fire`, `fiery`, `fruit`, `cool`, `magma`, `green`, `viridis`, `plasma`, `cividis`, `terrain`), `scale` (`lin`, `sqrt`, `cbrt`, `log`, `4thrt`, `5thrt`), `fscale` (`lin`, `log`), `saturation`, `win_func`, `orientation` (`vertical`, `horizontal`), `gain`, `legend`, `rotation`, `start`, `stop`, `drange`, `limit` and `opacity`. `showspectrum` adds `slide` (`replace`, `scroll`, `fullframe`, `rscroll`, `lreplace`), `overlap`, `data` (`magnitude`, `phase`, `uphase`) and `fps`. Positional values follow the AVOption order; aliases are skipped.

| | showspectrum | showspectrumpic |
|---|---|---|
| `size` | `640x512` | `4096x2048` |
| `color` | `channel` | `intensity` |
| `scale` | `sqrt` | `log` |
| `legend` | `0` | `1` |

The float options (`saturation` -10..10, `overlap` 0..1, `gain` 0..128, `rotation` -1..1, `drange` 10..200, `limit` -100..100, `opacity` 0..10) go through `set_string_number`: an expression over `default`/`max`/`min`/`none`/`all`, range-checked in double and stored as binary32. Errors keep opt.c's messages and Native's statuses: out of range is ERANGE 222, unparsable is EINVAL 234, an unknown option (including `slide`, `overlap`, `data` and `fps` on `showspectrumpic`) is 8, and `enable=` is 176. `size=none` fails configuration natively with ENOMEM (244); it is refused.

## config_output

- `dmax = expf(limit * M_LN10 / 20)` and `dmin = expf((limit - drange) * M_LN10 / 20)`, the products in binary64 and `expf` from the host.
- `stop` is clamped to `sample_rate / 2`. `start` or `stop` with `stop <= start` fails with EINVAL ("Stop frequency should be greater than start.").
- With `legend`, `start_x = (log10(sample_rate) + 1) * 25` (the host's `log10`), `start_y = 64`, and the picture grows by twice both.
- The channel height is `h` (combined, or horizontal) or `h / channels`; the channel width likewise. `fft_size` is twice the channel height (vertical) or width (horizontal). Only powers of two from 64 to 131072 are accepted: other lengths make `av_tx_init` pick PFA or naive codelets, which are not ported.
- The window: `window_func.h` as `avf_showspectrum.o` evaluates it: `(n * 2π) / (N - 1)` in binary64, the host `cos`, hamming as `fma(cos, -0.46, 0.54)`, blackman as two fused terms, bartlett and welch in plain double, one rounding to binary32. `overlap=1` takes the window's own overlap (a float: 0.661 for blackman). `hop_size = (int)((1.f - overlap) * win_size)`; below 1 it fails with EINVAL ("overlap ... too big").
- `win_scale = 1.f / sqrtf(Σ lut²)`, the float squares summed in double, in order.
- The frame rate is `sample_rate / hop_size` (times `1 / w` or `1 / h` for `fullframe`), `fps` when not `auto` (`av_parse_video_rate`; unparsable or zero fails with EINVAL), or `1/1` for `showspectrumpic`. The time base is its inverse.

## The column

- `run_channel_fft` shifts the channel's `win_size` history by `hop_size`, appends the chunk (zero-filled up to `hop_size`), multiplies by the window and runs `av_tx`'s forward complex FFT: `ff_tx_fft_sr_float_neon` on the reference (the shared `NeonSplitRadix`, every NEON fadd/fmul/fmla executed in order), or `fft_float_c` over `fft<n>_ns_float_c` under `-cpuflags 0` (`CSplitRadix`).
- With `start`/`stop` (zoom) it runs the chirp-z transform of the same windowed frame over twice the length: the chirp `h` (`cosf`/`sinf` of `n*n/2.f*phi` through the host's `__sincosf_stret`; `n*n` is a 32-bit product converted as unsigned), the modulated input, two forward FFTs, their product divided by `L`, the inverse FFT (the split-radix with the inverse permutation) and the demodulation of the first `M` bins. Every complex product contracts like the object code: the first product of each sum fused (`fmaf`), the second rounded.
- `magnitude = hypotf(re, im) * f` with `f = gain * win_scale * (log ? win_scale : 1)` rounded to float once; `showspectrumpic` accumulates them with `fmaf` and scales by `1.f / (consumed / spf)`. `phase = (atan2f(im, re) / M_PI + 1) / 2` in double.
- `get_scale` clips to `[dmin, dmax]`, then `log` is `fmaf(log10f(a), 20, drange - limit) / drange` and the others `(a - dmin) / (dmax - dmin)` followed by `sqrtf`, `cbrtf`, `sqrtf(sqrtf())` or `powf(a, 0.2f)`. The result is clipped to `[0, 1]` with `fmaxnm`/`fminnm`.
- `color_range` and `pick_color` keep the float roundings and the fused `fmadd`s of the object code (`uf += uf * sinf(...)` is one `fmaf`; the colour-table lerp is `fmaf(lo, 1 - t, hi * t)`); the channel-colour angle `(2π·ch)/n + π·rotation` is one binary64 `fma` rounded to float before `sinf`/`cosf`.
- `fscale=log` evaluates `bin_pos` with `-log2f(20)` folded (`0xc08a4d3c`): `exp2f(((log2f(range) - log2f(20)) * y) / h)`, `fmaf(e, 20, 20) * h / range`, then the fused interpolation between the two clipped bins.
- The channels' colour buffers are added to `{0, 127.5, 127.5, 0}` in channel order and written as `lrintf(clip(v, 0, 255))` (ties to even).

## Slides and frames

`replace` writes at the column position and advances it; `lreplace` starts at the last column and walks back; `scroll` moves the picture one column left (up in horizontal orientation) and writes the last column; `rscroll` moves it right and writes the first; `fullframe` fills the picture from the left and sends it when the position wraps, with the pts of its first column. `activate` consumes exactly `hop_size` samples per column (a shorter last chunk at EOF). The picture's pts is `av_rescale_q(chunk pts, 1/sample_rate, time base)`, and a picture is sent only when that pts exceeds the last one sent (always for `fullframe`). At EOF a partial `fullframe` picture is cleared from the column position over the whole width (or the rows from it in horizontal orientation) and sent. With `legend`, the current time is redrawn under the picture before each picture is sent.

`showspectrumpic` keeps every input frame until EOF, then takes `spf = win_size * (samples / ((win_size * sz) * ceilf(samples / (float)(win_size * sz))))` samples per FFT (at least 1) and averages `spb / spf` FFTs per column; the last chunk reuses the stale tail of the sample buffer, as natively. It draws the legend last, with the time labels from the sample count. With no samples there is no picture.

## Legend

`draw_legend` is ported as written: the borders and ticks (luma 200), the frequency labels (`get_hz`, `"%.2f"` of the float or `DC`), the time labels (`get_time`: `"%.2fs"`, `"%.2fm"` above `log10(seconds) > 3`, `"%.2fh"` above 6), `TIME`, `FREQUENCY (Hz)` (drawn downward in one orientation), `CREATED BY LIBAVFILTER`, `"<rate> Hz | <layout>"` (`av_channel_layout_describe`), `Zoom: <start> Hz - <stop> Hz`, the colour bar and its scale values (`"%.0f"` dB for `log`, `"%.3f"` otherwise, through `get_iscale`), and `dBFS`. `drawtext` XORs the CGA font into luma and sets alpha to 255 under each character. Native does not bounds-check any of these writes; a legend write that would leave the picture (for example the alpha blocks under `FREQUENCY (Hz)` on a 32x32 yuva444p picture) is refused.

## CLI path

- **Graph and input.** The graph has exactly one `showspectrum`/`showspectrumpic` node fed by one WAV, raw PCM or FLAC input, with the input-pad and `-map` rules of [showwaves](showwaves.md). The auto-inserted conversion to fltp is exact for every input format (u8, s16, s32, flt, dbl, packed or planar): swresample's to-float conversions have no NEON variant. A leading `+` on `-pix_fmt` disables that conversion too, and Native fails with EINVAL.
- **Pixel format.** `query_formats` offers yuv444p, yuvj444p and yuva444p; a target among them is drawn directly (rawvideo without `-pix_fmt` is yuv444p). Other targets go through the auto-inserted scaler from the yuv444p picture, which the filter flags full range: png gets rgb24 and bmp bgr24 by default, and `-pix_fmt` may ask for rgb24, bgr24, rgba, bgra, argb, abgr, rgb0, bgr0, 0rgb, 0bgr, gbrp or gray (`convertVideoFrame` with full-range input). The YUV targets of the scaler (yuv420p, yuv422p, nv12...) are refused: Native also converts them to limited range there, which is not ported.
- **Timing and outputs.** As for showwaves: cfr for rawvideo, image2 and image2pipe, vfr for framecrc and framemd5, frame duration 1, `-frames:v`, rawvideo/framecrc/framemd5 listings, BMP (image2, image2pipe, `-update 1`) and PNG. The pinned ffmpeg has no png encoder, so PNG follows the PNG-capable profile; the differential test checks it against the PNG encoder reference converting and encoding Native's full-range yuv444p picture (its own negotiation picks rgb24, as the port does).
- **Budget.** A planning pass runs the whole graph before the output opens, so every refusal (including legend bounds) and the picture count are known first. `showspectrumpic` keeps every sample until EOF, as natively, within the resident budget.

## Refused forms

All of these are refused with status 1 before any output: FFT lengths that are not powers of two from 64 to 131072 (or zoom transforms beyond 131072 points); `data=uphase` (its `unwrap` reads one element past the phase array); window functions other than rect, hann/hanning, hamming, blackman, bartlett and welch; legends that Native would draw outside the picture; `size=none`; the scaler's YUV targets; filters before, after or beside the node; several inputs, outputs or graphs; labeled pads whose framecrc/framemd5 output would also carry audio; image2 patterns, or several pictures without `-update 1`; output time options and other output options; instance names; generic options (`threads`); quoting; encoders other than rawvideo, png and bmp. The linear, graph, audio chain and timed paths do not know these filters and refuse them. These filters have no timeline and no runtime commands.

## Evidence

`tests/differential/showspectrum.test.ts` compares the port byte for byte with the pinned darwin-arm64 reference:

- library frames and pts (`showspectrum`, against framemd5) for 22 option sets and library pictures (`showspectrumpic`) for 9, on mono 440 Hz, a two-sine `amix`, stereo and three-channel 22.05 kHz inputs, in yuv444p, yuvj444p and yuva444p: every slide mode, both orientations, combined and separate, all six scales, both frequency scales, magnitude and phase, the six windows, overlap, gain, saturation, rotation, opacity, drange/limit, fps, zoom and legends;
- `showspectrumpic` on all 15 colour schemes, and the default 4096x2048 picture with its legend;
- CLI rawvideo (cfr), framecrc and framemd5 (vfr), with labels and `-map`;
- yuvj444p/yuva444p and 12 converted targets, `-frames:v 0/1/3`, `-lavfi`, `[0]`/`[0:0]` labels and `+yuva444p`;
- u8, s32, f32 and f64 inputs, and `-cpuflags 0` (the C transforms);
- short and empty inputs on rawvideo, framemd5 and image2;
- BMP (bgr24 by default, gray, bgra), image2pipe and `-update 1`;
- PNG against the PNG encoder reference (default rgb24, rgba, gray);
- 21 Native error statuses, with nothing opened;
- 20 refusals;
- refusal on the other paths;
- the CLI launcher.

`tests/unit/showspectrum.test.ts` checks the libm reproductions against `tests/fixtures/darwin-libm/showspectrum.json` (5,672 recorded host results, most of them arguments where the rounded binary64 function differs from the host) and their special paths, the window tables against the pinned `window_func.h` compiled with the reference flags (6 windows at 12 lengths), the transform's direction against a naive DFT, the option parsing and statuses, `config_output`'s derived values and refusals, and budget and misuse refusals. A deliberately naive restatement of the column pipeline (restated `get_scale`, `color_range` and `pick_color` for the channel and intensity schemes, with each picture rebuilt from a history of columns per slide mode instead of in-place moves) is compared with the port frame for frame over 8 option sets, one and two channels and two chunkings.

While they were written, the float libm ports were compared with the host over their whole domains with `tools/libm-probe/darwin-showspectrum.c blocks` (every binary32 argument of `expf` and `exp2f` below their saturation thresholds, of `log10f` and `log2f` up to infinity, of `powf(x, 0.2f)` on [0, 1], of `sinf` over every finite argument, of `cosf` over the non-negative ones (it works on `|x|`), and of `__sincosf_stret`'s sine over the non-negative and its cosine over the negative finite arguments; 268 million random pairs for `atan2f` and `hypotf`; 71 million `cos` arguments): no difference. `cbrtf` is correctly rounded on [0, 1], so `Math.fround(Math.cbrt(x))` reproduces it there (no argument lies within four binary64 ulps of a binary32 midpoint).

The linux-x64 reference, workerd and production Cloudflare were not run. uphase, zoom beyond 131072 points, the non-power-of-two FFT codelets, the other windows and the limited-range YUV scaler targets are not implemented.
