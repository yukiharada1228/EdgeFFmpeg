# lut3d, haldclut and lut1d video filters

`lut3d` grades colors through a 3D lookup table read from a file, `haldclut` through a 3D table taken from the frames of a second input (a Hald CLUT image), and `lut1d` through one 1D table per channel. All three are adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_lut3d.c` and `lut3d.h` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`); the x86 assembly (`x86/vf_lut3d.asm`) is not ported, since the reference is darwin-arm64. Provenance is in `packages/avfilter/NOTICE-LUT3D`. The descriptors are `packages/avfilter/src/video-ops/lut3d.ts` (lut3d, haldclut) and `lut1d.ts`; the file parsers are in `lut-file.ts`.

## Syntax

| Filter | Shorthand | Options |
|---|---|---|
| `lut3d` | `file:clut:interp` | `file` (string), `clut` (`first`/`all`, accepted and unused: the option table is shared with haldclut), `interp` (`nearest`, `trilinear`, `tetrahedral` default, `pyramid`, `prism`) |
| `haldclut` | `clut:interp` | `clut` (`first`/`all`, default `all`), `interp` as lut3d, and the framesync options `eof_action`, `shortest`, `repeatlast`, `ts_sync_mode` by name |
| `lut1d` | `file:interp` | `file`, `interp` (`nearest`, `linear` default, `cosine`, `cubic`, `spline`; the enum order is nearest, linear, cubic, cosine, spline) |

`interp` and `clut` are `AV_OPT_TYPE_INT` with named constants. As in `opt.c`, the unit's constants come before `default`/`max`/`min`/`none`/`all` in the expression table, so `clut=all` is 1 (the shared `filterIntegerOption` now orders them that way). Out of range is ERANGE (`Error applying option 'interp' to filter 'lut3d': Result too large`, exit 222), an unparsable value EINVAL (`Unable to parse "interp" option value "foo"`, 234), an unknown option ENOENT-style `Option not found` (8).

## LUT files

Native opens `file=` with `fopen` in `init`. Here option parsers are synchronous and run in every planner, so the command layer loads the files first:

- `VideoOperatorDescriptor.inputFiles(token)` names the files an operator opens, lexically from its option string. `videoFilterInputFiles(description)` applies it over `filterTopologyTokens` (the topology lexer without resolution).
- `createMediaBackend` and `createTimedVideoBackend` are wrapped by `withFilterInputFiles` (`packages/avformat/src/filter-files.ts`): it scans `-vf`, `-filter[:spec]`, `-lavfi` and `-filter_complex` wherever they appear, loads each absolute virtual path whole (bounded by the resident budget), and runs the backend inside `withVideoFilterFiles(files, ...)`.
- `withVideoFilterFiles` (`packages/avfilter/src/filter-files.ts`) installs the files for the command with a reference count per path; `videoFilterFile(path)` serves them to the parser. Overlapping commands may share a path only with identical content; a conflicting installation is refused before the command starts, so a parser never reads another command's file. Library callers of `compileVideoFilterChain`, `createReplayVideoExecution` and the timed planners wrap their calls the same way.
- Open failures are kept as errno: ENOENT, ENOTDIR and EACCES fail like Native (`<path>: No such file or directory`, exit 254; 236; 243). A directory opens and reads nothing (`fgets` fails with EISDIR), so it parses as an empty file. An empty name is `fopen("")`'s ENOENT (`: No such file or directory`).
- Relative names (Native resolves them against its working directory), names with `.`/`..` components and files nobody loaded are refused by name (`lut3d file needs an absolute virtual path: ...`, `unsupported-filter`).

Parsed tables are cached per loaded byte array and extension, so the repeated parses of one command's planners parse each file once.

### Parsers

`lut-file.ts` is a literal port of the text handling:

- `fgets` into a persistent 512-byte `line` buffer: at most 511 bytes through the newline, NUL-terminated, older bytes kept past the terminator, the buffer untouched at EOF. Lines longer than 511 bytes are split, and the tail is a line of its own (a blank tail is skipped by `skip_line`). `fget_next_word` reads the cineSpace prelut samples.
- `skip_line`, `strncmp` prefixes (`LUT_3D_SIZE`, `DOMAIN_MIN `, `3DLUTSIZE `, `in`/`out`/`values`, `CSPLUTV100`, `BEGIN METADATA`, ...), and the darwin libc `strtol(..., 0)` narrowed to `int` for sizes.
- `av_sscanf` `%f` and `%d` (libavutil/avsscanf.c, from musl): leading whitespace, sign, `inf`/`infinity`, `nan` with an optional `(n-char-sequence)`, `0x` hex floats, decimal floats. With `pok = 0` an exponent marker without digits (`1e`, `1e+`), a partial `inf`/`nan` word and `0x` without digits are match failures. Decimal and hexadecimal text is correctly rounded to binary32 (ties to even, subnormals, overflow to infinity), which is what `decfloat`/`hexfloat` with `bits = 24` give; a fast binary64 path is used unless its result lies exactly on a binary32 midpoint, where exact BigInt arithmetic decides. `%d` saturates at 2^64-1 (dropping the sign) and truncates to `int`.

Formats:

| Extension | Parser | Notes |
|---|---|---|
| `.cube` | `parse_cube` | lines before `LUT_3D_SIZE` are ignored; inside the table `DOMAIN_MIN`/`DOMAIN_MAX` and `TITLE` lines are read between entries; entries run red fastest and land at `lut[r*size2 + g*size + b]`; scale = `av_clipf(1/(max-min), 0, 1)` per channel |
| `.dat` | `parse_dat` | optional `3DLUTSIZE n` (default 33), blue fastest |
| `.3dl` | `parse_3dl` | a header line, then 17^3 integer triples divided by 4096 |
| `.m3d` | `parse_m3d` | `in`, `out` and the `values` channel order before the table; size is the smallest cube root of `in`; entries scaled by `1/(out-1)` |
| `.csp` | `parse_cinespace` | `CSPLUTV100`, `3D`, metadata blocks; per channel either a two-point input/output range or sampled curves (more than two points), resampled into the 65536-entry prelut (`lerpf` between the nearest samples, `sanitizef`, with Native's unnormalised mix); entries scaled by the output range |
| `.cube`, `.1dlut` (lut1d) | `parse_cube_1d` | `LUT_1D_SIZE` up to 65536, `DOMAIN_*`, `LUT_1D_INPUT_RANGE`, `TITLE` |
| `.csp` (lut1d) | `parse_cinespace_1d` | two-point ranges only |

Extensions match case-insensitively (`av_strcasecmp`). Without `file=`, lut3d uses the 32-point identity (`float c = 1./(size-1)`, entries `k*c` in float) and lut1d the 32-point 1D identity. Every init failure keeps Native's log line and status: `Unable to guess the format from the extension` (183), `Unrecognized '.x' file type` (234), `Unexpected EOF` (183), `3D LUT is empty` / `1D LUT is empty` (183), `Too large or invalid 3D LUT size` / `1D LUT size` (234), `in and out must be defined`, `invalid in (..) or out (..)` (183), `Not cineSpace LUT format`, `Not 3D LUT format`, `Not 1D LUT format` (234), `Unsupported number of pre-lut points.`, `Unsupported size combination: AxBxC.` (176), `Prelut size too large.` (183), `Invalid file, non increasing prelut.` (244, Native's ENOMEM), and bare `AVERROR_INVALIDDATA` (183, no line of its own). Native allocates a declared table before reading it; here the table grows only as far as the file can fill it (each entry needs a line), so a large declared size over a short file fails the same way without the allocation.

Native init failures are `VideoFilterInitError`s (a `VideoFilterParseError` subclass). The command wrapper and the linear rawvideo route report them with Native's message and exit status on every path; other filters' errors keep their existing handling.

## Kernels

The eight-bit kernels (`DEFINE_INTERP_FUNC(name, 8)` for packed layouts and `DEFINE_INTERP_FUNC_PLANAR(name, 8, 8)` for gbrp) follow the reference object code (`vf_lut3d.o`):

- input `src * (1.0f/255)`, then `apply_prelut` when a cineSpace prelut exists: `(s - min) * scale` clipped by `fmaxnm`/`fminnm` to `[0, 65535]`, `lerpf` between samples;
- `av_clipf(v * scale.c * lut_max, 0, lut_max)` as `FFMAX` then `FFMIN`;
- `NEAR(x)` is `(int)((double)x + .5)`; `PREV`/`NEXT` truncate and clamp to `lutsize - 1`; `d = x - prev` in float;
- every `lerpf` (`v0 + (v1 - v0) * f`) is one `fmadd`; tetrahedral is `fmadd(w3, D, fmadd(w2, C, fmadd(w0, A, w1*B)))`; pyramid and prism accumulate their terms with `fmadd` in source order and end with `fmadd(E*u, v, sum)`, where `E = ((a - b) - c) + d`;
- output `vec * 255.0f` through `fcvtzs` (NaN 0, saturating) and `av_clip_uint8`, alpha copied for the 4-byte layouts.

lut1d: `scale = (scale.c / 255.0f) * (lutsize - 1)`, `src * scale` without a clip, then per channel `nearest` (`NEAR`), `linear` (`lerpf`), `cosine` (`m = (1 - cosf((float)(d * M_PI))) * .5f` through the ported libsystem_m `cosf`, `darwinCosf`), `cubic` (`fmadd(a2, mu, fmadd(a0*mu, mu2, a1*mu2)) + a3`) and `spline` (a three-`fmadd` Horner chain with `c2 = fmadd(y3, -.5, fmadd(y2, 2, fmadd(y1, -2.5, y0)))` and `c3 = fmadd(y3 - y0, .5, (y1 - y2) * 1.5)`). `fma32` models every single rounding.

The kernels are per pixel, so slice threading does not change results.

## haldclut

Two inputs, `main` and `clut`, through the framesync-core port with `ff_framesync_init_dualinput`'s layout (main sync 2, EXT_STOP before and EXT_INFINITY after; clut sync 1, EXT_NULL before and EXT_INFINITY after; `eof_action`, `shortest` and `repeatlast` normalised as `ff_framesync_configure` does). The output takes the main input's size and clock.

`config_clut` takes the square `min(w, h)` of the CLUT: it must be `level^3` pixels wide (`The Hald CLUT width does not match the level`, logged at warning level, AVERROR_INVALIDDATA 183), with `level^2 <= 256` (`Too large Hald CLUT (maximum level is 16, or 4096x4096 CLUT)`, 234) and at least 2 entries per side (`allocate_3dlut`'s size error). The padding beyond the square is ignored, with Native's info-level note sent to the filter report.

Per framesync event (`update_apply_clut`): without a CLUT frame (before the first, EXT_NULL) the main frame passes unchanged; otherwise the table is reloaded from every CLUT frame (`clut=all`) or only the first (`clut=first`) and applied with lut3d's kernel (scale 1, no prelut). `update_clut_packed` reads the square in raster order into `lut[i*level2 + j*level + k]`, each channel divided by `255.0f`; `update_clut_planar` reads the G plane into r, B into g and R into b, as Native does.

## Formats

All three share `pix_fmts` (26 formats in declared order: packed RGB/RGBA at 8/16/64 bits, the padded `0rgb 0bgr rgb0 bgr0`, GBRP/GBRAP at 8 to 16 bits and f32). Frames run in the seven eight-bit layouts with frame storage here: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr` (ff_fill_rgba_map offsets) and `gbrp`. A negotiated format outside them is refused at plan time by name (`lut3d pixel format gbrap is not implemented`) before any output opens. Eight-bit YUV, gray and nv sources convert to `rgb24` through the auto-inserted scale and `yuva420p` picks `argb`, so they run. Native does pick a refused format for some sources accepted here, and those cases are refused although Native succeeds: padded RGB sources (`rgb0`, `bgr0`, `0rgb` keep their format), 10-bit YUV and gray (Native picks `gbrp10le`) and 16-bit gray/YUV (Native picks `rgb48le`). haldclut's inputs and output share one format (a common formats list), so YUV mains and CLUTs both convert to `rgb24`.

## Refused forms

- `enable=` (TIMELINE_GENERIC for lut3d/lut1d, TIMELINE_INTERNAL for haldclut) and the generic `threads`/`thread_type`/`extra_hw_frames` options.
- Runtime commands (`interp`, `file`, `clut`): `refusesCommands`.
- The 16-bit, padded, GBRAP, 9 to 16-bit planar and float kernels.
- LUT names outside the virtual filesystem's absolute paths; haldclut's framesync options parse through its own option table (Native's messages), not psnr's shared helper.

## Paths

lut3d and lut1d: `linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. haldclut: `graph`, `stream`, `actor` and `timed` through `frameSyncLayout`/`syncInstance`.

## Evidence

- `tests/unit/video-lut3d.test.ts`: independent restatements of the 3D and 1D kernels (BigInt-exact fused multiply-adds) on every layout and every file format, the `av_sscanf`/`strtol`/`fgets` semantics, every parser layout and init failure, option parsing, the file table (reference counts, conflicts, unloaded and relative names), command file discovery, Hald CLUT levels and loaders, and refusals.
- `tests/differential/video-lut3d.test.ts`: byte-exact comparisons with the pinned reference binary: every file format and interpolation on the seven layouts, CLI rawvideo/framecrc with implicit conversions, filter_complex branches, replay streams and multi-input graphs, the timed backend (producer and pull), haldclut over levels 2 to 4 with padding, clut=first/all and framesync options on the graph, stream, actor and timed paths, Native's statuses and messages for every broken LUT and option on all five paths with no output opened, and negotiation through the shared cases.
- `tests/differential/video-negotiation.test.ts`: the transcribed `pix_fmts` list for lut3d and lut1d in the shared negotiation cases.
