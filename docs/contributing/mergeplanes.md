# mergeplanes video filter

`mergeplanes` builds one frame from planes of up to four inputs. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_mergeplanes.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) with the framesync defaults of `framesync.c`. Provenance is in `packages/avfilter/NOTICE-MERGEPLANES`; the descriptor is `packages/avfilter/src/video-ops/mergeplanes.ts`.

## Syntax

`mergeplanes[=mapping:format:map0s:map0p:...:map3p]`, positionals in option order.

| Option | Type | Notes |
|---|---|---|
| `mapping` | `AV_OPT_TYPE_INT` (deprecated) | `[-1, 0x33333333]`, default `-1`; evaluated like `set_string_number` (hexadecimal included). In range, it fills the output planes from the last one up, two hex digits per plane (input high, plane low), overriding `mapNs`/`mapNp`; a digit above 3 fails (`Mapping with out of range input and/or plane number.`) |
| `format` | `AV_OPT_TYPE_PIXEL_FMT` | default `yuva444p`; must be planar with two or more components (`Only planar formats with more than one component are supported.`). Numeric ids and `none` are refused |
| `map0s`..`map3s`, `map0p`..`map3p` | `AV_OPT_TYPE_INT` `[0,3]` | input and plane of each output plane |

The filter has `highest mapped input + 1` input pads (`in0`..`in3`), including inputs no plane maps.

## Formats and synchronization

All input pads reference one format list (every format with the output's first-component depth, the same endianness above eight bits, and one plane per component), so the inputs negotiate a single format and a differing input is converted to the first one's (`[gray][yuv420p]` converts the second to `gray`); the shared `formats()` group reproduces this, and `outputFormats` gives the output `[format]`. Executable here: `yuv420p yuv422p yuv444p yuva420p gbrp` outputs from `yuv420p yuv422p yuv444p yuva420p gbrp gray` inputs; anything else (the default `yuva444p`, 10/16-bit) is refused by name before output. Semi-planar outputs (`nv12`, ...) are refused: `process_frame` copies `planewidth[1]` bytes into their interleaved chroma rows and leaves the rest of each row as the pool buffer held it.

Framesync runs every input at sync level 1 with `EXT_STOP` before and after (the defaults: repeatlast 1, shortest 0); the output takes input 0's size, aspect, time base and frame rate (join clock `first`), each event pts rescaled from the framesync time base. One-input mergeplanes (plane reordering) runs through the same synchronization. The output frame carries no properties but the pts and input 0's aspect (`ff_get_video_buffer` on the output link).

## config_output

In Native's order, all EINVAL: an input whose sample aspect ratio differs from input 0's, then per output plane `input N does not have P plane`, `output plane I depth ... does not match input N plane P depth ...` (the depth of the input component with the plane's index), and the width and height checks against `AV_CEIL_RSHIFT` chroma sizes.

## Refused forms

`enable=` (native: `Timeline ('enable' option) not supported`, 176), the generic options, runtime commands (`refusesCommands`), numeric/none formats, semi-planar outputs and formats without storage here.

## Paths

`graph`, `stream`, `actor` and `timed` (several inputs: no linear path).

## Evidence

- `tests/unit/video-extractplanes-mergeplanes.test.ts`: option parsing, the input list, config_output checks and an independent restatement of the plane copy.
- `tests/differential/video-extractplanes-mergeplanes.test.ts`: fourteen graphs (hex mapping and `mapNs/mapNp`, subsampled odd sizes, four inputs, unequal lengths and frame rates, one-input reordering, extractplanes round trips, converted inputs) on the media CLI and the producer/pull/activation schedulers in rawvideo and framecrc, the graph API, replay execution, negotiation against Native's auto-inserted converters, and the failures.
