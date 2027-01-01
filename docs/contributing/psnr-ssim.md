# psnr and ssim video filters

`psnr` and `ssim` compare a main input with a reference input, frame pair by frame pair, and pass the main frame on with per-frame quality metadata. They log an end-of-stream summary and can write per-frame statistics to a file. They are adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_psnr.c`, `libavfilter/psnr.c`, `libavfilter/vf_ssim.c` and `libavfilter/framesync.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-PSNR-SSIM`. The descriptors are `packages/avfilter/src/video-ops/psnr.ts` and `ssim.ts`, the shared helpers are in `quality-metric.ts`, and the framesync port is `packages/avfilter/src/framesync-core.ts`.

## Syntax

- `psnr[=stats_file:stats_version:output_max]`
- `ssim[=stats_file]`

Both filters also accept the framesync options by name. As in `ff_filter_opt_parse`, the positional slots are the class's own options without the `f` alias, because `f` shares `stats_file`'s offset. A value after the last slot fails with `No option name near '<rest>'` (EINVAL).

| Option | Type | Notes |
|---|---|---|
| `stats_file`, `f` | string | Per-frame statistics file. `-` means standard output. |
| `stats_version` (psnr) | INT `[1,2]`, default 1 | Version 2 writes a header line. Out of range gives ERANGE (222). |
| `output_max` (psnr) | BOOL, default 0 | Adds `max_*` fields (version 2 only). If `stats_file` is set and `stats_version < 2`, it fails with `stats_add_max was specified but stats_version < 2.` (EINVAL). |
| `eof_action` | INT `repeat`/`endall`/`pass`, default `repeat` | framesync child option |
| `shortest` | BOOL, default 0 | framesync child option |
| `repeatlast` | BOOL, default 1 | framesync child option |
| `ts_sync_mode` | INT `default`/`nearest`, default `default` | framesync child option |

Any other key fails with `Error applying option '<key>' to filter '<name>': Option not found` (status 8).

## Synchronization

`ff_framesync_init_dualinput` gives the main input sync level 2, EXT_STOP before and EXT_INFINITY after. It gives the reference sync level 1, EXT_NULL before and EXT_INFINITY after. `ff_framesync_configure` then normalizes the options:

- `repeatlast=0` or `eof_action=pass` becomes `pass`. The reference then gets sync 0 and EXT_NULL after.
- `shortest=1` or `eof_action=endall` becomes `endall`, with EXT_STOP after on both inputs. A `pass` that was already forced is not undone.

`framesync-core.ts` ports `framesync_advance`, the frame and status injection, the sync-level update (including `ts_sync_mode=nearest`) and `consume_from_fifos` literally. Two consequences of this logic:

- A frame is emitted only when the main input has a new frame. After the main input ends, a frame is emitted for each new reference frame, with the main frame repeated.
- A main frame without a reference frame passes unchanged, with no metadata and no count.

The output link takes:

- the framesync time base: `av_gcd_q` over the inputs with a nonzero sync level;
- the main input's frame rate;
- the main frame's duration.

If the input time bases differ, the filter logs `not matching timebases found between first input: a/b and second input c/d, results may be incorrect!` as a warning.

The same core runs on the stream, actor and timed paths. On the graph path the batches are already synchronized, so each batch gives one frame pair.

## Kernels

**psnr.** `sse_line_8bit` sums squared differences per line in unsigned 32-bit arithmetic, and the line sums are added in 64 bits. The rest is computed in double:

- `comp_mse = sum / (w*h)`;
- `mse = Σ comp_mse·planeweight`. This sum contracts to fmadd in the reference build (`vf_psnr.o`, scalar tail for fewer than eight components) and is modelled with `fusedMultiplyAdd`;
- `get_psnr = 10·log10(max² / (mse/n))`, where `max² = 65025`, and identical inputs print `inf`;
- `average_max = lrint(Σ max·planeweight)`.

Metadata keys are `lavfi.psnr.mse.<c>`, `lavfi.psnr.psnr.<c>`, `lavfi.psnr.mse_avg` and `lavfi.psnr.psnr_avg`, with `c` one of `y`/`u`/`v`/`a`, or `r`/`g`/`b`/`a` through gbrp's `rgba_map` (2, 0, 1). Values pass through `set_meta`'s `float` parameter and are printed with `%f`.

The stats file lines are `n:… mse_avg:%0.2f mse_<c>:%0.2f … psnr_avg:%0.2f psnr_<c>:%0.2f …`. The summary log is `PSNR y:%f u:%f v:%f average:%f min:%f max:%f`. Note that `min` is computed from the largest mse and `max` from the smallest, as Native does.

**ssim.** The C paths `ssim_4x4xn_8bit`, `ssim_end1` and `ssim_endn_8bit` are ported:

- 4x4 block sums are kept for two block rows;
- `ssim_end1` works on every 8x8 window at a 4-pixel step. It uses int32 arithmetic with float32 casts, float32 products and a float32 quotient;
- the float results are accumulated into a double per row and per slice.

`ssim_plane`'s slice partition is reproduced: `nb_jobs = min((planeheight[1]+3)>>2, nb_threads)`, with `ff_slice_pos` bounds and the per-job scores summed in job order. The result therefore matches Native under any pinned `-filter_threads` value. The remaining steps are:

- `c = score / (((w>>2)-1)·((h>>2)-1))`. Planes narrower or shorter than eight pixels give 0/0, which prints `nan`;
- `All = Σ coef·c`, contracted to fmadd in `vf_ssim.o`;
- `ssim_db` returns `inf` when `|1-ssim| <= 1e-9` or the value is NaN.

Metadata keys are `lavfi.ssim.<C>`, `lavfi.ssim.All` and `lavfi.ssim.dB`. Stats lines are `n:… Y:%f U:%f V:%f All:%f (%f)`. The summary log is `SSIM Y:%f (%f) … All:%f (%f)`.

`log10` is evaluated correctly rounded from a 256-bit computation. The darwin libm `log10` of the reference build misrounds about 1.2e-4 of random arguments by one ulp, and V8's `Math.log10` misrounds about 3%, by up to two ulps. Such a difference shows in the printed text only at a float or decimal rounding boundary.

`%f` and `%0.2f` are exact decimal conversions with ties to even, so `14498.125` prints as `14498.12`.

## Formats

`formats()` is each filter's native `pix_fmts` list, in declared order:

- psnr has 54 formats: gray and planar YUV/YUVA at 8–16 bits, yuv440p/411p/410p, the yuvj formats, and GBRP/GBRAP.
- ssim has 38 formats: gray, planar YUV without alpha, the yuvj formats and GBRP.

Frames run here only in the eight-bit layouts with frame storage: gray, yuv420p, yuv422p, yuv444p and gbrp, plus yuva420p for psnr.

Negotiation matches Native for every executable source pair:

- rgb24 and bgr24 become gbrp;
- nv12 and nv21 become yuv420p;
- yuva420p stays yuva420p for psnr and becomes yuv420p for ssim;
- packed RGBA becomes gbrp for ssim;
- packed RGBA becomes gbrap for psnr. This format has no frame storage here and is refused by name (`negotiates gbrap, which is not implemented`) before any output opens.

A high-bit-depth input would be refused in the same way.

## Logs, statistics and outputs

Executors take an optional `VideoFilterReport`. `log(instance, level, text)` receives Native's av_log text, and `openStats(instance, path)` returns a line sink. The instance is called when the filter is configured, which is when Native's `init` runs.

On the CLI, in both `createMediaBackend` (stream path) and `createTimedVideoBackend`:

- logs become `filter-log` diagnostics (`filter-warning` for warnings), in the form `[Parsed_psnr_0] PSNR …`;
- `stats_file=-` becomes one `filter-stdout` diagnostic per line;
- statistics files need absolute virtual paths. They are buffered within the resident budget and published with overwrite once the command succeeds.

`-f null` outputs are accepted by `createMediaBackend` only. They open no file and use passthrough synchronization, and an unlabeled graph output is bound to the first output file. Stateful joins therefore run on the stream path even in single-source graphs. `createTimedVideoBackend` still refuses `-f null` (`Unsupported output format`) before any output opens; use mapped rawvideo/framecrc outputs there.

The summary is logged however the node ends, as Native's `uninit` does: at EOF, at an output frame limit, or on failure. Native's frame count under an output limit is not deterministic (its filter thread runs ahead), so that case is not compared.

## Refused forms

- `enable=`: `Psnr timeline expressions are not implemented` / `Ssim timeline expressions are not implemented`. Native accepts timelines.
- Runtime commands (`refusesCommands`).
- Inputs of different sizes: `Width and height of input videos must be same.` (EINVAL).
- A `stats_file` when the executor has no report sink.
- A node whose replay output feeds several outputs on the stream path.
- Duplicate statistics paths, and statistics paths that collide with inputs or outputs.
- Formats without frame storage, as described under [Formats](#formats).

## Paths

The filters run on the `graph`, `stream`, `actor` and `timed` paths. They have no linear path, because joins are not allowed in linear chains.

## Evidence

- `tests/unit/video-psnr-ssim.test.ts`:
  - printf formatting, the correctly rounded `log10`, option parsing and its statuses;
  - framesync normalization, and the core against a naive dual-input restatement;
  - psnr against an independent MSE restatement, and ssim against a naive window-by-window restatement;
  - the descriptor contract.
- `tests/differential/video-psnr-ssim.test.ts`, byte-exact against the pinned reference binary:
  - metadata (through `metadata=print:file=`), stats files and summary logs on the stream, actor and timed paths, for every executable format;
  - every framesync option, mixed frame rates and `ts_sync_mode=nearest`;
  - ssim slice partitions under `-filter_threads` 1, 2, 3, 5 and 16, NaN chroma and `inf`;
  - the single-source graph path through `split`;
  - the CLI: `-lavfi … -f null -` on the media backend; mapped framecrc/rawvideo outputs, stats files and stdout on the media backend and the timed producer, pull and activation schedulers;
  - negotiation of source pairs, and refusals before any output opens.
