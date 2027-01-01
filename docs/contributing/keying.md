# Keying and alpha-plane video filters

`chromakey`, `hsvkey`, `lumakey` and `despill` key or clean up a colour range, `alphamerge` copies a gray frame into the alpha channel of another input, and `alphaextract` turns the alpha channel into a gray frame. They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_chromakey.c` (chromakey only), `vf_hsvkey.c` (hsvkey only), `vf_lumakey.c`, `vf_despill.c`, `vf_alphamerge.c` with `framesync.c`, and the `alphaextract` filter of `vf_extractplanes.c` (extractplanes itself is not ported). Provenance is in `packages/avfilter/NOTICE-KEYING`. The descriptors are in `packages/avfilter/src/video-ops/` (`chromakey.ts`, `hsvkey.ts`, `lumakey.ts`, `despill.ts`, `alphamerge.ts`, `alphaextract.ts`, shared helpers in `keying-common.ts`), and the host libm restatements are in `packages/avfilter/src/xfade-libm.ts`.

## Syntax

Positional arguments fill the options in declaration order; FLOAT and DOUBLE options are expressions with the `default`, `min`, `max`, `none` and `all` constants, range-checked in double and stored as float32 (FLOAT) or double (DOUBLE).

| Filter | Options (shorthand order) |
|---|---|
| `chromakey` | `color` (COLOR, default `black`, the `av_parse_color` port of [colorkey.md](colorkey.md)), `similarity` (FLOAT `[0.00001,1]`, 0.01), `blend` (FLOAT `[0,1]`, 0), `yuv` (BOOL, 0) |
| `hsvkey` | `hue` (FLOAT `[-360,360]`, 0), `sat` (FLOAT `[-1,1]`, 0), `val` (FLOAT `[-1,1]`, 0), `similarity` (FLOAT `[0.00001,1]`, 0.01), `blend` (FLOAT `[0,1]`, 0) |
| `lumakey` | `threshold` (DOUBLE `[0,1]`, 0), `tolerance` (DOUBLE `[0,1]`, 0.01), `softness` (DOUBLE `[0,1]`, 0) |
| `despill` | `type` (INT `[0,1]` with the constants `green`=0 and `blue`=1), `mix` (FLOAT `[0,1]`, 0.5), `expand` (FLOAT `[0,1]`, 0), `red` (FLOAT `[-100,100]`, 0), `green` (FLOAT `[-100,100]`, -1), `blue` (FLOAT `[-100,100]`, 0), `brightness` (FLOAT `[-10,10]`, 0), `alpha` (BOOL, 0). A positional `green` is the type constant; `green=` is the scale. |
| `alphamerge` | no own options, so no shorthand (`alphamerge=x` fails with `No option name near 'x'`); the framesync options `eof_action` (`repeat`, `endall`, `pass`), `shortest`, `repeatlast` and `ts_sync_mode=default` by name |
| `alphaextract` | none: the filter has no private class, so `alphaextract=x` fails with `No option name near 'x'`, `x=1` with `Option not found` (exit 8) and `enable=` with `Timeline ('enable' option) not supported` (exit 176), as in native |

## Kernels

- **chromakey** (`do_chromakey_slice`, depth 8). The key chroma is the colour's second and third bytes with `yuv=1`, else `RGB_TO_U`/`RGB_TO_V` with `FIXNUM(x) = lrint(x*1024)` (173, 339, 512, 429, 83), an arithmetic `>> 10` and the uint16 store (`green` gives 86/74). Each output alpha is the binary64 mean over a 3x3 window of `sqrt((du²+dv²)/130050)` compared with the float32 similarity, or `(uint8)(av_clipd((diff-similarity)/blend,0,1)*255)` when `blend > 0.0001`. The nine window slots are `memset` to the key once per slice, and `get_pixel_uv` leaves a slot unchanged outside the frame, so edge samples keep the last in-frame value written to that slot (or the key at the slice start). The slice split (`ff_slice_pos` over `FFMIN(height, threads)` jobs) therefore changes the alpha of the left and last columns, and the kernel takes the thread count from the graph profile (`-filter_threads` / `-filter_complex_threads`, 16 when unset, the timed backend's fixed profile). The actor frame context and the timed executor now carry that profile.
- **hsvkey** (`do_hsvkey_pixel`, depth 8). The key hue is `FFSIGN(hue) * M_PI * fmodf(526.f - fabsf(hue), 360.f) / 180.f` in double, stored as float32 (`FFSIGN(0)` is -1, so the default key is negative and skips `atan2f`). Everything else is float32 as `vf_hsvkey.o` evaluates it: `atan2f(uf, vf) + M_PI` in double, `uf*uf + vf*vf` as `fmadd(uf, uf, vf*vf)`, the distance as `fmadd(d, d, fmadd(-(2·sat·val·|sat_key|)·|val_key|, cosf(|hue_key| - hue), fmadd(sat², val², sat_key²·val_key²)))`, `fmaxnm` with 0, `sqrtf`, then 0 below the similarity, 255 when `blend <= FLT_MIN`, else the clipped ratio times 255 truncated. `atan2f` and `cosf` are the host libsystem_m functions, which are not correctly rounded (`fround(Math.atan2)` differs on 3738 of the 65536 eight-bit chroma pairs, `fround(Math.cos)` on about 0.05% of floats in [-8, 8]). `hostAtan2f` restates the host's octant logic, exact diagonals and two-lane rational kernel; `hostCosf` is the host sinf code on `|x|` with the quadrant advanced by one, sharing `hostSinf`'s reduction table and polynomials. The x86_64 arithmetic profile and the linux-x64 numeric profile, whose references link glibc, are refused at plan time on every path: `validate` receives the run's platform (`VideoValidateContext`), so the refusal comes before any output opens, and the frame kernel repeats it.
- **lumakey** (`config_input`, `do_lumakey_slice8`). `white = av_clip_uint8((threshold+tolerance)*255)` and `black = av_clip_uint8((threshold-tolerance)*255)` truncate the double before clipping, `so = softness*255` truncates. Luma in `[black, white]` clears alpha, luma in the softness band ramps it with C integer division, and every other pixel keeps its alpha (255 after an automatic conversion from a format without alpha).
- **despill** (`do_despill_slice`). float32 throughout: `factor = (1-mix)*(1-expand)`, the spill map `max(key - fmadd(red, mix, other*factor), 0)` (green or blue screen), each channel `fmadd(brightness, spill, fmadd(spill, scale, c))`, zero unless positive, else the float32 product by 255 truncated by `fcvtzs` and clipped; `alpha=1` writes `(1-spill)*255` the same way. The contractions are those of `vf_despill.o`.
- **alphamerge** (`do_alphamerge`). The writable main frame receives the key frame's luma in the alpha byte of the packed layouts (`ff_fill_rgba_map`) or in plane 3 (`av_image_copy_plane`); an event without a key frame (EXT_NULL) passes the main frame unchanged.
- **alphaextract** (`extract_plane`, map 3). A gray frame of the input size with the input's properties and `AVCOL_RANGE_JPEG` (`metadata.colorRange = 2`), from the packed alpha byte (`extract_from_packed`, step 4) or the alpha plane.

chromakey, hsvkey, lumakey and despill are per pixel apart from chromakey's window state, so the thread count only matters for chromakey.

## Formats

| Filter | Native list (declared order) | Executable here | Native picks refused here |
|---|---|---|---|
| chromakey, hsvkey | yuva420p, yuva422p, yuva444p, then the 9/10/12/16-bit YUVA members | yuva420p | yuva444p (packed RGB, gray, gbrp, yuv444p sources), yuva422p (yuv422p) |
| lumakey | yuva444p, yuva422p, yuva420p, then the 9/10/12/16-bit YUVA members | yuva420p | as above |
| despill | argb, rgba, abgr, bgra | all four | none |
| alphamerge | main: yuva444p, yuva422p, yuva420p, gbrap, rgba, bgra, argb, abgr; key: gray | yuva420p and the four packed layouts; gray | yuva444p (yuv444p), yuva422p (yuv422p) |
| alphaextract | the vf_extractplanes 8-bit, high-depth (LE) and float (LE) lists; output gray for 8-bit inputs | input yuva420p, rgba, bgra, argb, abgr; output gray | the deeper inputs (their gray9..grayf32 outputs are not modelled) and ya8, where native reads `src[x * 2 + 3]` (map 3 on a non-RGB packed format: the next pixel's alpha, and past the row end for the last column) |

YUV sources of the YUVA filters (yuv420p, nv12, nv21, yuvj420p) convert to yuva420p with an opaque alpha plane. despill converts every non-RGBA source to argb. alphamerge's negotiation matches native on all 14 executable sources (rgb24, bgr24, gray and gbrp pick argb). alphaextract's input pad negotiates its own format and its output pad gray, through the new `outputFormats` descriptor member; a negotiated format without alpha fails like native with `Requested planes not available.` (EINVAL, exit 234) before any output opens.

## Timeline, commands and clocks

- chromakey, hsvkey, lumakey and despill declare `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`: `enable=` runs on the activation and producer schedulers, where a disabled frame passes unchanged; the scoped paths and the pull scheduler refuse it before output.
- alphamerge's `TIMELINE_INTERNAL` `enable=` and `ts_sync_mode=nearest` are refused. Native runtime commands (`process_command` of chromakey, hsvkey, lumakey and despill) are refused by `refusesCommands` with `<name> runtime commands are not implemented`; alphamerge and alphaextract have none.
- alphamerge runs the framesync dualinput profile (main sync 2, EXT_STOP before and EXT_INFINITY after; key sync 1, EXT_NULL before and EXT_INFINITY after, then `ff_framesync_configure`'s rules: `repeatlast=0` or `eof_action=pass` gives the key EXT_NULL after and sync 0 and overrides `endall`; `shortest=1` or `endall` gives EXT_STOP after). `config_output` gives the output the main link's time base, frame rate and aspect ratio, which the `first` join clock reproduces when the framesync time base is the main one; other time base pairs (for example a 25 fps main and a 10 fps key) are refused before output. Different main and key sizes fail like native (`Input frame sizes do not match (WxH vs WxH).`).

## Native crashes not reproduced

The reference crashes, rather than failing, on some graphs; EdgeFFmpeg has no native bytes to match there and the tests avoid them:

- `vflip` before `alphamerge` with a planar main: native flips by a negative linesize, and `do_alphamerge` copies `FFMIN(main_linesize, alpha_linesize)` bytes per row, a negative width (SIGBUS). Packed mains are not affected. EdgeFFmpeg frames always have positive strides and produce the flipped merge.
- An nv12 source behind `vflip` into `alphaextract` (SIGSEGV during negotiation); EdgeFFmpeg refuses it with `Requested planes not available.`, the error native gives without `vflip`.

## Paths

chromakey, hsvkey, lumakey, despill and alphaextract run on `linear`, `graph`, `stream`, `actor` and `timed` with the stateless `frame` function (`actorFrame` adds the timeline). alphamerge runs on `graph`, `stream`, `actor` and `timed`; it has two inputs, so no linear chain can hold it. The PNG CLI path takes single chains, so alphamerge reaches PNG output only through the other paths.

## Evidence

All comparisons run the pinned reference binary at test time on macOS arm64.

- `tests/unit/video-keying.test.ts` (9 tests): option parsing and refusals, the native lists and descriptor flags, independent restatements of the chromakey window (every slice count), the hsvkey float32 evaluation (BigInt `fusedMultiplyAdd` as `fmaf`), lumakey, despill, alphamerge/alphaextract and the framesync profiles, the frame checks, and planning on every path.
- `tests/differential/video-keying.test.ts` (13 tests): 32 option sets on yuva420p, yuv420p, nv12 and the packed layouts at three sizes and 1, 3 and 16 threads on the linear plan; hsvkey over every eight-bit chroma pair (six settings, a 512x512 frame); testsrc and smptebars fixtures through the media CLI in framecrc, rawvideo and per-frame framemd5; PNG output through the pinned PNG encoder; filter_complex branches at 1 and 4 threads; replay execution and the multi-input CLI; the timed backend's producer, pull and activation schedulers; enable= timelines; option and format refusals before output on every path; command refusals; negotiation from all 17 accepted sources; the x86_64 / linux-x64 hsvkey refusal before output on the linear, graph, stream, producer, pull and activation paths.
- `tests/differential/video-alpha-planes.test.ts` (9 tests): alphaextract on every executable alpha source and the native failures without alpha; alphaextract through the media CLI, its graph path and the timed backend; gray PNG output; alphamerge with a second gray input (testsrc and smptebars mains and keys, unequal lengths, every framesync option form) on the media CLI and the three timed schedulers; alphamerge on the graph path and replay execution; alphamerge negotiation from 14 sources; refusals before output on three backends; command refusals; the ya8 alphaextract refusal before output on every path, with native's over-read output checked against its `src[x * 2 + 3]` restatement.
- `tests/differential/hsvkey-libm.test.ts`: the `atan2f`/`cosf` restatements against a probe linked with the host libm (every eight-bit chroma pair, every 997th float in [-8, 8], thresholds, special values and 200000 random operands; about 2.65 million comparisons, no mismatch).
- `tests/differential/video-negotiation.test.ts` checks the transcribed chromakey, hsvkey, lumakey and despill lists in the shared negotiation cases.
