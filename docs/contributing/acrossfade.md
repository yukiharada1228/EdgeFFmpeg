# acrossfade

`acrossfade` (`packages/avfilter/src/audio-graph/acrossfade.ts`) crossfades consecutive audio clips. It needs two or more inputs,
so it runs in `-filter_complex` graphs on the [audio graph runtime](audio-filter-graph.md), next to amix, amerge, join and asplit:

```sh
npm run ffmpeg -- --root ./media -- -i /intro.wav -i /talk.wav -filter_complex 'acrossfade=d=0.5:c1=squ:c2=par' /joined.wav
```

The upstream source is `libavfilter/af_afade.c` at the pinned commit (9.0.2, `946fcce07b6dcd0331c8cc609192aeff5e1924f8`): the
`acrossfade_options`, the `CROSSFADE`/`CROSSFADE_PLANAR` kernels, `fade_samples`, `pass_frame`, `pass_samples`,
`pass_crossfade`, the 9.0.2 `activate()` (with `xfade_idx` and N inputs), `acrossfade_init` and `acrossfade_config_output`.
The gains reuse `afadeGain` from the [afade](afade.md) port. Provenance is in `packages/avfilter/NOTICE-ACROSSFADE`.

## Options

Positional values follow the declaration order without aliases: `inputs`, `nb_samples`, `duration`, `overlap`, `curve1`,
`curve2`.

| Option | Alias | Values | Default |
|---|---|---|---|
| `inputs` | `n` | decimal integer, 1 to INT32_MAX (at most 32 pads per filter in the graph runtime) | 2 |
| `nb_samples` | `ns` | decimal integer, 1 to INT32_MAX/10 | 44100 |
| `duration` | `d` | duration, 0 to 60 s; a nonzero value replaces `nb_samples` with `av_rescale(d, rate, AV_TIME_BASE)` | 0 |
| `overlap` | `o` | `set_string_bool` | 1 |
| `curve1`, `curve2` | `c1`, `c2` | a curve name or its `CurveType` number (-1 to 22) | `tri` |

Implemented curves are those whose `fade_gain` needs only `+ - * /` and `sqrt`: `nofade` (-1), `tri` (0), `ipar` (5), `qua` (6),
`cub` (7), `squ` (8), `par` (10), `desi` (15), `quat` (19). The libm curves (`qsin`, `esin`, `hsin`, `log`, `cbr`, `exp`,
`iqsin`, `ihsin`, `dese`, `losi`, `sinc`, `isinc`, `quatr`, `qsin2`, `hsin2`, by name or number) are refused:
`acrossfade curve <name> requires unimplemented libm functions`. Out-of-range values, unknown options and malformed booleans
or durations fail like Native; integer expressions and timeline `enable` are refused.

## Behaviour

- Negotiation: `FILTER_SAMPLEFMTS_ARRAY(sample_fmts)` (s16, s16p, s32, s32p, flt, fltp, dbl, dblp) with one format, rate and
  layout list shared by every pad, as the default query does. Input format conversions are the runtime's converters.
  Inputs whose sample rates or channel layouts differ are refused before output (`acrossfade inputs with different sample
  rates need the automatic aresample conversion Native inserts, which is not implemented`; the same for layouts), where
  Native inserts `aresample`. A `duration` that rounds to zero samples at the link rate is refused.
- `activate`: frames of the current clip pass through while more than `nb_samples` samples stay queued; at its EOF all but
  the last `nb_samples` pass (`pass_samples`). The next clip is read until it holds `nb_samples` (twice that when it is
  sandwiched between two others) or ends; then `pass_crossfade` runs and the index moves on (`ff_filter_set_ready(ctx, 10)`).
  The last clip passes frame by frame until EOF.
- `pass_crossfade`: a sandwiched clip that ended keeps half of its samples for the next fade-out. With `overlap`, the
  crossfade is `min(queued0, queued1, nb_samples)` samples long (the surplus of the first clip passes first); without it,
  the first clip's tail fades out with `curve1` and the next clip's head fades in with `curve2`.
- Timestamps restart at 0 and advance by the samples output; frame sizes follow the input frames outside the fades.
- The "shorter than crossfade duration" warnings are not reproduced.

### Arithmetic

From the pinned darwin-arm64 object `af_afade.o`:

- `gain0 = fade_gain(curve1, n-1-i, n, 0, 1)`, `gain1 = fade_gain(curve2, i, n, 0, 1)` (`fade_gain` is an out-of-line call).
  Its `ipar` branch contracts `1 - (1-g)*(1-g)` into `fmsub`; `crossfadeGain` computes it with one rounding (`fma64`), which
  differs from afade's unfused formula on a share of indices. The final `silence + (unity - silence) * gain` is fused too,
  but is exact for 0 and 1. The other implemented curves round as `afadeGain` does.
- `d = s0*gain0 + s1*gain1` is `fmadd(s0, gain0, s1*gain1)` in double in the scalar and the vectorised loops.
- Stores: flt narrows with `fcvt`; s16 keeps the low 16 bits of the int32-saturated truncation (`fcvtzs` then `strh`), so gains
  that sum above one wrap; s32 truncates. For s32 results outside int32 the scalar loop saturates and the vectorised channel
  loop wraps (`fcvtzs.2d` plus `uzp1`); which one runs depends on the channel count, so such results are refused
  (`acrossfade s32 results outside the int32 range depend on Native vectorisation, which is not implemented`).
- The fades of `overlap=0` are `d = s * gain`, one multiplication.
- Non-finite flt/dbl samples in a crossfade or fade are refused.

## Evidence

Native evidence is the pinned darwin-arm64 reference (`.build/reference/ffmpeg`) at test time. Inputs are built by the pinned
build: speech-like sine bursts with silence gaps (`sine`, `anullsrc`, `concat`), full-scale tones, noise, s32/f32/f64/u8, a clip
shorter than the crossfade, stereo bursts, and FLAC and raw renditions.

`tests/differential/acrossfade.test.ts`:

| Test | Comparisons |
|---|---|
| curve pairs × `ns`/`d`/`nb_samples` spellings × overlap and `overlap=0`, plus positional, numeric-curve, alias, `ns=1`, `ns=17`, `ns=301` forms as WAV and framemd5 | 82 |
| flt, dbl, s32, full-scale s16 (wrapping) and stereo with four curve pairs in both overlap modes; u8 and mixed s16/s32 inputs; short clips; crossfades longer than the clips; three inputs; one input; FLAC and raw input; labelled pads; raw, f32, s24 and framecrc outputs; asplit feeding both pads | 66 |
| the programmatic graph API: framemd5 pts, size and md5 | 1 run |
| refusals: mismatched rate and layout, 15 libm curves and a numeric one, expressions, a zero-sample duration, s32 overflow (Native runs these); 9 option errors where Native fails too; nothing is opened | 30 |

`tests/unit/acrossfade.test.ts` (6 tests) covers option parsing, the gains against a restatement (ipar through the exact BigInt
multiply-add), an independent restatement of the whole output for every format, six curve pairs, both overlap modes and three
frame splits (288 runs) plus three-input chains, the s16 wrap and s32 refusal, negotiation, the stream refusals, budgets and
cancellation.

No workerd, production Cloudflare, linux-x64 or compatibility certification evidence.
