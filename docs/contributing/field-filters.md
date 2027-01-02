# Field and interlace utility filters

`separatefields`, `weave`, `doubleweave`, `telecine`, `fieldorder`, `setfield` and `setparams` split, pair, pull down, reorder and flag the fields of interlaced video. They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_separatefields.c`, `vf_weave.c`, `vf_telecine.c`, `vf_fieldorder.c` and `vf_setparams.c`. Provenance is in `packages/avfilter/NOTICE-INTERLACE`. The descriptors are in `packages/avfilter/src/video-ops/{separatefields,weave,telecine,fieldorder,setparams}.ts`, the flag provenance checks in `video-ops/field-flags.ts`, and the kernels and converters in `packages/avfilter/src/video-interlace.ts`.

## Frame flags

Timed frame events carry `interlaced` (`AV_FRAME_FLAG_INTERLACED`) and `topFieldFirst` (`AV_FRAME_FLAG_TOP_FIELD_FIRST`). Both are absent (unset) on decoded rawvideo frames. Rate converter outputs may set them (`VideoRateOutput.interlaced`/`topFieldFirst`). Pushed frames keep their own flags unless the output sets them, and generated frames have none unless set. Frame, resize, identity, retime and select nodes keep the event flags. This matches Native: `av_frame_copy_props` copies them, and `vf_scale.c` restores the input flags after converting. setpts reads `INTERLACED` from the event.

Flags are exact only when they travel as Native sets them. The readers of the flags (separatefields, fieldorder, select, and yadif and bwdif with `parity=auto` or `deint=interlaced`) therefore refuse, at plan time, any rate operator outside this family (and outside `fps`, `yadif` and `bwdif`) that sits between them and an upstream flag setter. Those operators rebuild frames without the flags. yadif and bwdif clear the interlaced flag and keep `cur`'s top-field flag, as `yadif_common.c` does. trim and select pass flagged frames unchanged, and select's `interlace_type` reads both flags.

## Options

All integer options follow `set_string_number`: unit constants, `default`/`min`/`max`/`none`/`all`, decimal literals and Native's 234/222/8 statuses.

| Filter | Options (shorthand order) | Notes |
|---|---|---|
| separatefields | none | Any value gives `No option name near` (234). `enable=` gives 176. |
| weave, doubleweave | `first_field` (0..1: `top`/`t`, `bottom`/`b`) | `enable=` gives 176. |
| telecine | `first_field`, `pattern` (string, default `23`) | An empty pattern gives `No pattern provided.` (183). A non-digit gives `Provided pattern includes non-numeric characters.` (183). A pattern of zeros only is refused, because it makes Native's encoder fail. `enable=` gives 176. |
| fieldorder | `order` (0..1: `bff`, `tff`; default `tff`) | `enable=` (timeline generic) is refused. |
| setfield | `mode` (-1..2: `auto`, `bff`, `tff`, `prog`) | `enable=` gives 176. Colour options give `Option not found`. |
| setparams | `field_mode`, `range` (-1..2), `color_primaries` (-1..256), `color_trc` (-1..256), `colorspace` (-1..17), `chroma_location` (-1..6), `alpha_mode` (-1..2) | These use the `vf_setparams.c` constant tables. `enable=` gives 176. |

## Behaviour

- **separatefields** runs under its own `activate`. A frame first yields the pending second field of the previous frame, with pts `prev + cur` (or NOPTS) and that frame's duration. It then yields its own first field, with pts `pts * 2`. The first field is the bottom one unless the frame is top field first. Both fields clear the interlaced flag and keep the top-field flag. EOF flushes the pending field with pts `prev + EOF pts`, and that pts becomes the output EOF pts (without a pending field, the EOF pts is passed on unscaled, as in Native). Any other acknowledged input status sets no output status: `activate` falls through to `FF_FILTER_FORWARD_WANTED` and `FFERROR_NOT_READY`. The output time base is `num/(den*2)` and the frame rate `(num*2)/den`, neither reduced. Odd heights fail with `height must be even` (AVERROR_INVALIDDATA, 183) before output. Heights of the form 4n+2 on 4:2:0 layouts are refused, because Native's bottom field reads past the chroma plane there. Fields are copied line by line.
- **weave** pairs frames under the default `activate`. Each pair makes a fresh frame twice the height, built by `weave_slice`: at the last slice the compensation drops one line for odd subsampled chroma heights, so the thread count changes no byte. The frame takes the later frame's properties and duration and pts `cur / 2` (truncated). The output time base is `(num*2)/den` and the frame rate `num/(den*2)`, neither reduced. A held odd frame is dropped at EOF. The output EOF pts is `guess_status_pts`, the current input pts rescaled to the output time base.
- **doubleweave** keeps the clock. Each frame after the first is woven with the previous one, using the previous frame's pts and the current frame's duration and properties. The field order swaps with the parity of the input `frame_count_out`.
- Both weave variants set the interlaced flag. The top-field flag is set for `first_field=top` and cleared for `bottom`.
- **telecine** runs under the default `activate`. `config_output` multiplies the time base by `2n/sum` and the frame rate by `sum/2n` (`av_mul_q`, reduced) and computes `ts_unit`. An unknown input rate fails with `The input needs a constant frame rate; current rate of n/d is invalid` (EINVAL). Each pattern digit is a field count:
  - A buffered picture first merges with the current one. Its `first_field` lines come from the buffer.
  - Whole copies follow, one per two fields.
  - An odd remainder is buffered.

  Outputs take the current frame's properties and duration and pts `start_time + av_rescale(frames sent, ts_unit)`. `start_time` is latched from the first pts, and latched again while it is NOPTS. The flags come from the output's `s->frame` slot, where they only accumulate: a merge sets interlaced and sets or clears the top-field flag, a copy ORs in the input's flags, and interlaced is never cleared.
- **fieldorder** moves interlaced frames of the other field order one line up (`tff`) or down (`bff`). With at most two lines the line step is zero. The top-field flag is then set or cleared. Progressive and same-order frames pass unchanged. A writable frame (`av_frame_is_writable`) is shifted in place, so the replacement line is read after it has been overwritten. Otherwise a fresh frame is filled, and its replacement line is the original. The timed planner derives writability from the upstream chain (`upstreamStep`):
  - Frames from weave, doubleweave or a converting scale are writable.
  - Frames from telecine are not, because it keeps references to its outputs.
  - Interlaced frames straight from the decoder are refused. Native's writability there depends on thread timing: the rawvideo frame can share the packet buffer. Repeated runs of the pinned build differ (2 of 150, 3 of 100).
  - Unknown producers, fieldorder after fieldorder, and non-writable frames of at most two lines are also refused. In the last case Native leaves the other lines of the fresh frame uninitialised.
- **setfield** and **setparams** pass every frame unchanged and set the field flags: `prog` clears interlaced, and `bff`/`tff` set it and clear or set the top-field flag.

## Colour properties

setparams parses `range`, `color_primaries`, `color_trc`, `colorspace`, `chroma_location` and `alpha_mode` with Native's constants, bounds and statuses. Frames here carry no colour properties, and the timed backend's outputs (rawvideo, framecrc) record none. So these options are accepted only where they change no byte. Any converting `scale` downstream of a non-auto colour property is refused at plan time: explicit, inserted by negotiation, or from `-pix_fmt`. Native's converter reads these properties there; for example, `range=pc` before a conversion gives full-range output. Filters that read a property downstream are refused the same way (`readsColorProperties`): blackdetect reads `color_range` for its full-range thresholds, so `setparams=range=pc,blackdetect` would otherwise report black frames that Native does not; palettegen reads `color_trc` (its non-sRGB warning), psnr, ssim and alphamerge `color_range` (warnings) and overlay `alpha_mode`.

## Formats

| Filter | `query_formats` |
|---|---|
| separatefields, setfield, setparams | every format (no `query_formats`) |
| weave, doubleweave | every non-paletted format, `monow`/`monob` included |
| telecine | no paletted or bitstream formats |
| fieldorder | no paletted or bitstream formats, at least one component, and no vertical chroma subsampling |

The formats with frame storage on the timed path run byte-exact: `yuv420p`, `yuv422p`, `yuv444p`, `gray`, `nv12`, `nv21`, packed RGB, `yuva420p`, `gbrp`, `rgb8`/`bgr8`/`rgb4_byte`/`bgr4_byte`, `monow`/`monob` and `rgb565le`. The others are refused by name before output:

- The 10/16-bit layouts, `ya8` and `rgb0`.
- `pal8`, converted to `rgb24` for the filters that reject palettes.
- For fieldorder, yuv420p and nv12 inputs, which negotiate `yuyv422`; `yuva420p` negotiates `yuva422p`.

The 10/16-bit layouts have frame storage only on the linear path, where rate operators do not run.

## Output time base

The framecrc muxers of the timed backend print the stream time base reduced, as `avpriv_set_pts_info` does. Packet timestamps keep their values, because the rescale is between equal rationals. weave's `2/50` link therefore prints `1/25`, as in Native.

## Not covered

- yuv4mpegpipe, mpeg2video and mjpeg outputs of flagged frames. The timed backend writes only rawvideo and framecrc, and the media backend refuses these rate operators, so the `It`/`Ib` header and the encoders' field order are not compared.
- The media backend (linear, frame-graph and replay paths), multi-node graphs (`chainOnly`), runtime commands, generic thread options and quoting.

## Evidence

- `tests/unit/video-field-filters.test.ts` checks the following against independent restatements of the C loops:
  - Option parsing with Native statuses.
  - Field extraction, weave with compensation, the telecine merge, and fieldorder in place and copied, on padded strides across eight layouts.
  - Clocks, and converter timestamps, durations, flags, telecine slot flag accumulation and EOF pts.
  - Rate output flags and the upstream provenance and writability rules.
- `tests/differential/video-field-filters.test.ts` compares byte for byte with the pinned reference binary (`-filter_threads 1`):
  - 54 chains × 7 time profiles (756 rows per scheduler; every third row on the producer, read-frames, queued and scheduled schedulers) (input `-ss`, output `-t`, `-frames:v`, `-r`, `-fps_mode vfr`/`passthrough`), run on the activation, pull, producer, read-frames, queued and scheduled schedulers, in framecrc, rawvideo and framecrc with the filter time base. The chains include the round trips `separatefields,weave` and `weave,separatefields`, `telecine,separatefields`, `telecine,fieldorder`, the setters, `setpts` INTERLACED, colour properties, stripped frame rates and neighbouring timed operators.
  - The scoped spellings on every fitting source, in ten layouts, four sizes (odd widths, odd heights for the weave and telecine chains), three rates and 0-9 frames.
  - 20 option spellings.
  - 25 errors with Native's status and message.
  - trim, select, yadif and bwdif on flagged frames: 27 chains × 3 time profiles on every scheduler.
  - Refusals before any output, including colour property readers and flag readers behind foreign rate operators.
  - Negotiation from 26 rawvideo formats.
  - Per-frame MD5 against Native framemd5.
