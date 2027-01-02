# stereotools audio filter

The bounded linear audio chain accepts `stereotools` and `stereotools=<options>`, adapted from `libavfilter/af_stereotools.c` at the pinned commit (provenance in `packages/avfilter/NOTICE-STEREOTOOLS`). It runs on the PCM CLI paths (WAV, AIFF, AU, W64, raw PCM, framecrc, a `-f lavfi` anoisesrc input) and through `AudioFilterChain.process`. FLAC input is refused before decoding (`FLAC input to stereotools requires additional Native evidence`).

```sh
npm run ffmpeg -- --root ./media -- -i /input.wav -af 'stereotools=mode=ms>lr:slev=0.5:base=0.3:delay=-7.5:phase=90' -c:a pcm_f64le /out.wav
```

## Options

All 20 native options, with native names, defaults and ranges. Options are parsed like libavfilter's `process_options`: `:`-separated `key=value` pairs, shorthand values in declaration order until the first key, quoting and escaping, a repeated key keeps its last value. DOUBLE values are AVOption expressions (with `default`, `min`, `max`, `none`, `all`); INT values accept their constant names or an expression, range-checked as a double and rounded with `llrint`; BOOL values take the native names or whole integers.

| Option | Type | Default | Range |
|---|---|---|---|
| `level_in`, `level_out`, `slev`, `mlev` | double | 1 | 0.015625–64 |
| `balance_in`, `balance_out`, `sbal`, `mpan`, `base` | double | 0 | -1–1 |
| `softclip`, `mutel`, `muter`, `phasel`, `phaser` | bool | 0 | |
| `mode` | `lr>lr`, `lr>ms`, `ms>lr`, `lr>ll`, `lr>rr`, `lr>l+r`, `lr>rl`, `ms>ll`, `ms>rr`, `ms>rl`, `lr>l-r` or 0–10 | `lr>lr` | |
| `delay` | double, ms | 0 | -20–20 |
| `sclevel` | double | 1 | 1–100 |
| `phase` | double, degrees | 0 | 0–360, whole degrees |
| `bmode_in`, `bmode_out` | `balance`, `amplitude`, `power` or 0–2 | `balance` | |

Refused before any output is opened (`unsupported-filter`):

- Native refuses these too: out-of-range values (`Value <v> for stereotools option <name> out of range [<min> - <max>]`, native exit 222), unparsable values and booleans (exit 234), unknown options (exit 8), values after the last shorthand option or after a key (exit 234).
- Native accepts these, but they are not implemented: `softclip=1` (native runs libm `atan` on every sample), a `phase` that is not a whole degree (its `__sincos_stret` result is not tabulated), `enable` and the other generic options, runtime commands (`process_command`; the chain takes none), and inputs native would remix implicitly (mono, three or more channels, a non-default two-channel mask). `sclevel` is accepted and only feeds softclip.

## Execution

`formats()` is native's `['dbl']` and the constraint requires `channels === 2 && channelLayout === 'stereo'`. The step streams: one output frame per input frame, timestamps and sizes unchanged, with the delay line (`FFALIGN((sample_rate + 9) / 10, 2)` doubles, declared in `reserve().stateBytes`) carried across frames. `nbuf = trunc(sample_rate * |delay| / 1000)` made even, and the read index `(pos - nbuf + 1 + length) % length` (right, delay > 0) or `(pos - nbuf + length) % length` (left, delay < 0) follow the C source.

The kernel follows `filter_frame` statement by statement, with the multiply-adds the pinned macOS arm64 object fuses (`af_stereotools.o`, 13 fmadd sites, read from the disassembly and the mode jump table): the `l`/`r` mixes of modes 0, 2, 6, 7, 8 and 9 are `fma(m*mlev, min(1, 2-mpan), S*slev*min(1, 2-sbal))` and `fma(m*mlev, min(1, mpan), -(S*slev*min(1, sbal)))`; the stereo base is `fma(-sb, R, fma(sb, L, L))`; the phase rotation is `fma(l, cos, -(r*sin))` and `fma(l, sin, r*cos)`. Balance gains per mode are the C expressions (`stereotoolsBalance`). Fused operations use `fma()` in `src/audio/native-arithmetic.ts` (Boldo–Melquiond emulation, BigInt fallback outside the normal range). The phase coefficients come from `referenceLibm('sincos', phase / 180 * M_PI)` (see `docs/contributing/reference-libm.md`).

## Evidence

- `tests/unit/stereotools.test.ts` (5 tests): parse results, constants, expressions, shorthand and exact refusal messages; delay line, nbuf, balance gains and the 361 tabulated phases; negotiation for every input format, constraint refusals, reservations; output equal to a statement-by-statement restatement of the C loop (exact BigInt multiply-adds) for 22 option sets at 15/1001/8000/44100 Hz under 3 frame splittings (264 comparisons), s16 input conversion, input ownership; refusals of non-stereo frames, rate changes, allocation limits and cancellation.
- `tests/differential/stereotools.test.ts` (3 tests) against `.build/reference/ffmpeg`, run on the pinned macOS arm64 reference:
  - 442 raw PCM comparisons: 44 option sweeps (every mode by name, balance modes in and out, mutes, phase inversions, base, delay, phase, levels, shorthand) at 8000/44100/48000 Hz from stereo u8/s16/s32/f32/f64, into f64 and for f64 input also f32 and s16;
  - 60 framecrc/raw comparisons: raw and WAV input, `asetnsamples` splits, two stereotools in series, `volume`/`aformat` neighbours, input `-ss`/`-t`, output `-ss`/`-t`/`-frames:a`, and delay lines at 15, 100, 1001, 11025, 96000 and 192000 Hz;
  - 16 refusals with native's exit status beside ours (non-zero, nothing written, exact message).

## Unsupported

softclip; fractional phases; FLAC input; `enable`; runtime commands; automatic sample-rate conversion next to stereotools; non-stereo input. The arithmetic models the macOS arm64 reference (fmadd contraction, Apple libm); other platforms are not claimed.
