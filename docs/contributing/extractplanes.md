# extractplanes video filter

`extractplanes` splits the selected planes of one input into gray frames, one output pad per plane. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_extractplanes.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-EXTRACTPLANES`; the descriptor is `packages/avfilter/src/video-ops/extractplanes.ts`. `alphaextract` (the same source file) keeps its own descriptor.

## Syntax

`extractplanes[=planes]`. `planes` is `AV_OPT_TYPE_FLAGS` (default `1`, the `r` constant) with the constants `y u v r g b a`; `+`/`-` terms accumulate on the current value like `av_opt_set`, and flags skip the range check. `init` appends one pad `outN` per bit of `(planes & 0xf) | (planes >> 4)` in bit order, so `y`/`r`, `u`/`g` and `v`/`b` name the same plane index. Labels bind the pads in that order: `extractplanes=a+y[o0][o1]` gives Y on `o0` and A on `o1`.

With one selected plane the filter runs on linear chains (`-vf`). Several planes need `-filter_complex`; `-vf` fails like the ffmpeg CLI (`Simple filtergraph '(null)' was expected to have exactly 1 input and 1 output ...`, EINVAL).

## Formats

The input list is native's `in_pixfmts_le` (shared with `alphaextract`). The output list is dynamic, like `query_formats`: the depth and endianness of the first format the input's source offers choose `gray`, `gray9le`, ..., `gray16le` or `grayf32le`, and a disagreeing list waits (EAGAIN). Every negotiator (linear, frame graph, activation) models the rounds through the `dynamicOutputFormats` descriptor hook: the node's links stay unmerged until it answers, it is asked again after its input link merged, and a node that never answers fails with Native's `The following filters could not choose their formats: Parsed_extractplanes_N` (EIO, exit 251), e.g. behind `scale`. A big-endian first candidate is refused.

Frames run in `yuv420p yuv422p yuv444p yuva420p gray ya8 rgb24 bgr24 rgba bgra argb abgr rgb0 bgr0 0rgb 0bgr gbrp` and, on linear chains only (where 10/16-bit links are executable), `yuv420p10le yuv422p10le yuv444p10le yuv420p16le gray10le gray16le`, which give `gray10le`/`gray16le`.

## Kernel

`config_input` checks the requested planes against the format (R|G|B for RGB formats, else Y and U|V with three or more components, A with the alpha flag; otherwise `Requested planes not available.`, EINVAL) and remaps RGB pad indices through `ff_fill_rgba_map`. Pads reading plane 1 or 2 after the remap get `AV_CEIL_RSHIFT` chroma sizes. `extract_plane` copies `av_frame_copy_props` and sets `AVCOL_RANGE_JPEG` when the remapped index is 3 (the alpha plane, but also `abgr`'s and `0bgr`'s packed red byte, as native does). Packed inputs copy `depth` bytes at `x * step + comp * depth`; planar inputs copy the plane's `av_image_fill_linesizes` width.

## Several output pads

Frame operators declare `padGeometry` and `padFrame` for pads beyond 0. The frame graph stores one value per pad, replay execution opens one flow per pad, the timed executor spools the input once and maps it per pad, and the activation actors port `activate` (one pad frame per open output, the input status to every output, `FF_FILTER_FORWARD_WANTED_ANY`). Native's `FF_FILTER_FORWARD_STATUS_BACK_ALL` closes the input when any output has a status; in the ffmpeg CLI a finished output (`-frames`) never sets one, so the other outputs keep running, which is what the actors do. When a filter on a branch closes its input (`trim`), native stalls; those filters are chain-only here.

## Refused forms

- `ya8` with the alpha plane: native keeps map 3 on this packed non-RGB format and reads the next pixel's alpha and past the row.
- Inputs outside the kernel list, big-endian first candidates, `planes` values selecting no plane (native fails in fftools with a graph without outputs), the generic options, `enable=` (native: `Timeline ('enable' option) not supported`, 176) and runtime commands (`refusesCommands`).

## Paths

`linear` (one pad), `graph`, `stream`, `actor` and `timed`.

## Evidence

- `tests/unit/video-extractplanes-mergeplanes.test.ts`: option parsing, the dynamic output list, an independent restatement of every plane of each layout, refusals.
- `tests/differential/video-extractplanes-mergeplanes.test.ts`: every plane of 23 source layouts at odd and even sizes on linear chains, `-vf` on the media CLI and the timed backends, multi-output graphs on the graph API, replay execution, the media CLI graph and stream paths and the producer/pull/activation schedulers (rawvideo and framecrc), output `-frames` bounds, negotiation by depth, and the failures with Native's messages and statuses before any output opens.
