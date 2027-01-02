# Inverse telecine filters

`fieldmatch`, `decimate` and `detelecine` undo 3:2 (and other) pulldown: fieldmatch rebuilds progressive frames from the fields of neighbouring telecined frames, decimate drops the duplicate frame of every cycle and restamps the rest, and detelecine inverts a known telecine pattern. They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_fieldmatch.c`, `vf_decimate.c` and `vf_detelecine.c`. Provenance is in `packages/avfilter/NOTICE-IVTC`. The descriptors are in `packages/avfilter/src/video-ops/{fieldmatch,decimate,detelecine}.ts` and the kernels and converters in `packages/avfilter/src/video-ivtc.ts`.

All three are registered video operators with role `rate` on the activation actors and the timed executor (`chainOnly`, `refusesCommands`), reached on the CLI through `createTimedVideoBackend` with declared rawvideo input (framecrc and rawvideo outputs; framemd5 is compared as per-frame MD5). The classic chain `fieldmatch,decimate` turns a 30000/1001 telecined clip into 24000/1001 progressive frames byte for byte like Native.

## Options

Integer options follow `set_string_number` (unit constants, `default`/`min`/`max`/`none`/`all`, decimal literals, statuses 234/222/8); booleans follow `set_string_bool`; doubles go through the expression evaluator with the range check. Positional values follow the declaration order. `enable=` gives 176 (no timeline support).

| Filter | Options (shorthand order) | Init and configuration errors | Refused |
|---|---|---|---|
| fieldmatch | `order` (-1..1: `auto`, `bff`, `tff`), `mode` (0..5: `pc`, `pc_n`, `pc_u`, `pc_n_ub`, `pcn`, `pcn_ub`; default `pc_n`), `ppsrc`, `field` (-1..1: `auto`, `bottom`, `top`), `mchroma` (default 1), `y0`, `y1` (0..INT_MAX), `scthresh` (0..100, default 12), `combmatch` (0..2: `none`, `sc`, `full`; default `sc`), `combdbg` (0..2: `none`, `pcn`, `pcnub`), `cthresh` (-1..255, default 9), `chroma` (default 0), `blockx`, `blocky` (4..512, default 16), `combpel` (0..INT_MAX, default 80) | `blockx and blocky settings must be power of two`, `Combed pixel should not be larger than blockx x blocky` (EINVAL, 234) | `ppsrc=1` (the clean source input), `combdbg=pcn`/`pcnub` |
| decimate | `cycle` (2..25, default 5), `dupthresh` (0..100, default 1.1), `scthresh` (0..100, default 15), `blockx`, `blocky` (4..512, default 32), `ppsrc`, `chroma` (default 1), `mixed` | `blockx and blocky settings must be power of two` (234); at configuration `blockx and blocky must be at least one chroma sample` and `The input needs a constant frame rate; current rate of n/d is invalid` (234) | `ppsrc=1`, `mixed=1` (variable frame rate output) |
| detelecine | `first_field` (0..1: `top`/`t`, `bottom`/`b`), `pattern` (string, default `23`), `start_frame` (0..13) | `No pattern provided.`, `Provided pattern includes non-numeric characters.`, `Provided start_frame is too big.` (AVERROR_INVALIDDATA, 183; a pattern of zeros only always fails the last), the constant frame rate EINVAL (234) | see [detelecine's buffers](#detelecines-buffers) |

The refusals come after Native's own option and init checks, so an invalid option still fails with Native's status.

## Behaviour

- **fieldmatch** runs under its own `activate`. The sliding window prv/src/nxt starts with prv == src on the first frame; every later frame makes src's decision, and EOF repeats the last frame as nxt, so every input frame gives one output with its own pts and duration and the output keeps the input clock. Each decision:
  - takes the parity from `order` (or the frame's `AV_FRAME_FLAG_INTERLACED`/`AV_FRAME_FLAG_TOP_FIELD_FIRST` when `auto`, defaulting to top field first) and the matching field from `field`;
  - compares the p/c (and n for the `pcn` modes) matches with `compare_fields`: the `build_diff_map` motion map over `tbuffer` (the instance's calloc'd buffer, never cleared, whose rows past the ones written keep what earlier planes and frames left at whichever pitch wrote them), the [1 4 1] field differences with the `y0`/`y1` exclusion band, and the float32 `(int)((accum / 6.0f) + 0.5f)` normalisation and ratios;
  - tests a scene change (`combmatch=sc`) from `luma_abs_diff` with the `lastn`/`lastscdiff` cache, whose initial `lastn` of 0 is reproduced;
  - runs `checkmm` over the mode's alternative matches, scoring each weave with `calc_combed_score` on a flat `av_image_alloc(w, h, format, 32)` combing mask: with `chroma=1` the 16-bit mask writes spill over the luma rows and into the chroma planes for 4:2:2 and 4:4:4 exactly as Native's pointer walk does;
  - forwards src itself for an mC match (or a still combed frame with `combmatch=full`), otherwise a fresh weave (`copy_fields`) with src's properties. AV_FRAME_FLAG_INTERLACED is cleared, or set for a frame still combed (score >= `combpel`) with the top-field flag from the matching field.
  Every input status passes to the output with its own pts (EOF after the flush).
- **decimate** runs under its own `activate`. Each frame's metrics compare it with the previous one (the last frame of the previous cycle for the first; INT64_MAX without one): half-block sums of absolute differences over the luma (and chroma with `chroma=1`, the blocks shifted by the subsampling), the largest 2x2 sum (`maxbdiff`, -1 without a 2x2 cell) and the total. A complete cycle drops the last scene change (`totdiff > scthresh`) when no frame is below `dupthresh`, else the lowest `maxbdiff` (the first of equal minima). Kept frames leave with duration 1 and pts `start_pts` (the first kept pts rescaled into the output time base, or 0), then last pts + 1. EOF forwards the partial cycle whole and sets the output status with the last output pts (0 before any). The output time base is `1/fps * cycle/(cycle-1)` (`av_mul_q`) and the frame rate its inverse: 30000/1001 gives 24000/1001.
- **detelecine** runs under the default `activate`. `start_time` latches the first pts (again while it is NOPTS). Pending skipped fields drop whole frames (two or more) or buffer the frame (one); otherwise the next non-zero pattern digit decides between the buffered picture as is, a merge of this frame's `first_field` lines with the buffered picture, and this frame as is, possibly buffering it. `start_frame` enters the pattern part-way (`init_len`). Outputs take this frame's properties (flags included) and duration, and pts `start_time + av_rescale(frames sent, ts_unit)`. `config_output` multiplies the time base by `sum/2n` and the frame rate by `2n/sum` (`av_mul_q`). The input status reaches the output with `guess_status_pts`.

## detelecine's buffers

`vf_detelecine.c` hands its two output buffers on as `av_frame_clone` and overwrites them on the next input frame without `ff_inlink_make_frame_writable` (which `vf_telecine.c` calls). Native's pixels are therefore those the first reader sees:

- At the output the encoder thread races the next `filter_frame`: one command on a 30-frame clip gave 25 different framecrc in 25 runs. The output here is the snapshot at emission, which is what Native gives with a `copy` filter right after detelecine (deterministic over the same 25 runs); the differential tests compare against that.
- A consumer inside the graph that still holds a frame (decimate, fieldmatch, tmix, yadif, fps, ...) reads it after the overwrite; so do frame filters that pass or reference the buffer instead of copying it. detelecine accepts downstream only pass-through nodes (`null`, `setpts`, `trim`, `select`, `setfield`, `setparams`, non-converting `format`/`scale`), a converting scale (which reads at once) and the output (`downstreamCheck`).
- When detelecine's input queues several frames at once, the graph runs detelecine again before its consumer has read the previous outputs (it precedes the consumer in the filter list): `telecine,detelecine,copy` repeats frames (A A B B where the snapshot is A A' B C). The decoder and one-to-one filters hand over one frame per drain; a rate operator upstream is refused (`upstreamStep`).

## Frame flags

fieldmatch reads the field flags with `order=auto` (the planner checks their provenance with `requireFieldFlags`) and sets them; decimate forwards frames unchanged and detelecine copies the input's flags, so the three join the field family of `video-ops/field-flags.ts` (flags exact through them), fieldmatch as a flag setter. fieldorder after detelecine is refused by detelecine's downstream rule.

## Formats

| Filter | `query_formats` | Runs here |
|---|---|---|
| fieldmatch | yuv444p, yuv422p, yuv420p, yuv411p, yuv410p | yuv420p, yuv422p, yuv444p (gray, RGB, GBRP and NV12 sources convert as in Native); yuv411p/yuv410p have no frame storage and are refused by name |
| decimate | vf_decimate `pix_fmts` (8-16 bit planar YUV/YUVA, yuvj, gray) | yuv420p, yuv422p, yuv444p, yuva420p, gray; more than eight bits refused by name (`decimate of yuv420p10le (more than eight bits per component) is not implemented`) |
| detelecine | no paletted or bitstream formats | every format with frame storage on the timed path |

fieldmatch shapes whose Native output is undefined are refused before output: odd compared plane heights (compare_fields reads one line past the plane), combed planes below four lines, and heights not above `blocky / 2` (the first VERTICAL_HALF of calc_combed_score reads past the mask's first plane).

## Not covered

- `ppsrc=1` (both filters), decimate `mixed=1`, fieldmatch `combdbg`.
- The media backend (linear, frame-graph and replay paths), multi-node graphs (`chainOnly`), runtime commands, generic thread options and quoting.
- 9-16 bit layouts (no frame storage on the timed path) and yuv411p/yuv410p.

## Evidence

- `tests/unit/video-ivtc.test.ts` checks, against independent restatements: option parsing with Native statuses, the clocks, the weaves, the combing score (2-D mask, chroma spread on 4:2:0 and per-pixel attribution to the four block grids; 150 cases), decimate's block metrics and drop choice, and converter properties: telecine then detelecine returns the source frames (three patterns, both field orders, start_frame), fieldmatch recovers only source frames from a telecined clip and decimate then restores the source sequence with pts 0..n-1, flags of unmatched frames, EOF and empty inputs, and the detelecine neighbour rules.
- `tests/differential/video-ivtc.test.ts` compares byte for byte with the pinned reference binary (`-filter_threads 1`; a `copy` after each detelecine, see above), on clips telecined by the pinned build (testsrc, testsrc2, moving noise and a scene cut; yuv420p, yuv422p, yuv444p and gray; 64x48, 48x36 and 40x20; 0-30 frames; patterns 23, 3322 and 2):
  - 61 chains × 7 time profiles × 2 (854 rows per scheduler; every third row on the producer, read-frames, queued and scheduled schedulers) (input `-ss`, output `-t`, `-frames:v`, `-r`, `-fps_mode vfr`/`passthrough`), on the activation, pull, producer, read-frames, queued and scheduled schedulers, in framecrc, rawvideo and framecrc with the filter time base, through `-vf` and `-filter_complex`;
  - the default spellings and a full-option fieldmatch/decimate chain on every one of the 384 sources;
  - 24 option spellings, 26 errors with Native's status and message, 18 refusals before any output, the media backend refusals, negotiation from 14 rawvideo formats, and per-frame MD5 against Native framemd5 with the 1001/24000 time base of `fieldmatch,decimate`.
