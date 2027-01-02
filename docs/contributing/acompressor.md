# acompressor audio compressor

The bounded linear audio chain accepts `acompressor` and `acompressor=<options>`, adapted from the single-input path of `libavfilter/af_sidechaincompress.c` at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8` (provenance in `packages/avfilter/NOTICE-ACOMPRESSOR`). The descriptor is `packages/avfilter/src/audio/acompressor.ts`; the kernel it shares with [agate](agate.md) is `packages/avfilter/src/audio/dynamics.ts`, and the libm it needs is [darwin-libm](darwin-libm.md). It runs on the PCM CLI paths (WAV, AIFF, AU, W64, raw PCM, framecrc) and through `AudioFilterChain.process`. FLAC input is refused before decoding with `FLAC input to acompressor requires additional Native evidence`.

```sh
npm run ffmpeg -- --root ./media -- -i /input.wav -af 'acompressor=threshold=0.05:ratio=8:attack=5:release=100:makeup=2' -c:a pcm_s16le /compressed.wav
```

## Options

All 12 options of the shared `acompressor/sidechaincompress` class, with native names, defaults and ranges. Positional values fill them in this (declaration) order until the first named option; a repeated option takes its last value.

| Option | Type | Default | Range |
|---|---|---|---|
| `level_in` | double | 1 | 0.015625–64 |
| `mode` | `downward`, `upward` or 0/1 | `downward` | |
| `threshold` | double | 0.125 | 0.000976563–1 |
| `ratio` | double | 2 | 1–20 |
| `attack` / `release` | double, ms | 20 / 250 | 0.01–2000 / 0.01–9000 |
| `makeup` | double | 1 | 1–64 |
| `knee` | double | 2.82843 | 1–8 |
| `link` | `average`, `maximum` or 0/1 | `average` | |
| `detection` | `peak`, `rms` or 0/1 | `rms` | |
| `level_sc` | double | 1 | 0.015625–64 |
| `mix` | double | 1 | 0–1 |

`level_sc` is parsed and range-checked, but has no effect: `acompressor_filter_frame` passes `level_in` as the sidechain gain, and so does the port.

Double values are plain decimals with optional sign and exponent (`0.5`, `.5`, `+0.5`, `1e-1`, `-0`), parsed with `Number`, which rounds exactly as `strtod` does. Integer options take the unit's constant names or plain integers. The range check uses the AVOption bounds as doubles, as `av_opt_set` does.

Refused before any output is opened (`unsupported-filter`), each with an `acompressor` message:

- Native refuses these too: out-of-range values (`Value <v> for acompressor option <name> out of range [<min> - <max>]`, native exit 222), unknown options (exit 8), a 13th positional value or a positional value after a named one (`No acompressor option name near '<rest>'`, exit 234), empty values and unknown constant names (exit 234), `enable` (native: `Timeline ('enable' option) not supported`), and `sidechaincompress` in the linear chain, which needs two inputs (`Unsupported audio filter: sidechaincompress (...use -filter_complex)`); it runs in `-filter_complex` graphs ([sidechaincompress](sidechaincompress.md)).
- Native accepts these, but they are not implemented: `av_expr` expressions, SI and `dB` suffixes, and the `default`/`min`/`max` constants (`-20dB`, `0.1+0.1`, `1k`, `default`). Their results go through libm and expression code whose darwin results are not verified here, and they feed the double arithmetic directly. Also refused: fractional values for integer options (native rounds `0.4` to 0), the generic `threads`/`thread_type`/`extra_hw_frames` options, and quoting or escaping.
- Runtime commands. Native has `process_command` for every option. The linear audio chain has no command source, and `asendcmd` is refused there as an unsupported filter (it delivers commands to [sidechaincompress](sidechaincompress.md#runtime-commands) in `-filter_complex` graphs).
- Automatic sample-rate conversion around the step: `acompressor with sample rate conversion is not implemented`.

## Execution

`formats()` is native's `['dbl']` (`FILTER_SINGLE_SAMPLEFMT(AV_SAMPLE_FMT_DBL)`), so every input format negotiates packed `dbl` and the encoder converts afterwards. acompressor is a stream step. It reframes, because `lin_slope` carries across frames from zero, so output time selection runs the filter from the first sample. It allocates one output frame per input frame. Sample counts, frame boundaries and timestamps are unchanged. `reserve()` declares one frame and the 8-byte `lin_slope`.

`compressor_config_output` is reproduced in its C order. `thres = log(threshold)`, the knee bounds are `threshold / sqrt(knee)` and `threshold * sqrt(knee)`, the adjusted bounds are their squares, `knee_start`/`knee_stop` are their logs, and the compressed knee points are `(k - thres) / ratio + thres`. The coefficients are `FFMIN(1., 1. / (time * sample_rate / 4000.))`.

Per sample, as `compressor()`:

1. The detector is `|x * level_in|`, either the maximum or the channel average (summed left to right, then divided), and squared for `rms`.
2. `lin_slope += (abs - lin_slope) * coeff`. The pinned build fuses this into one `fmadd` (verified in `af_sidechaincompress.o`), and so does the port.
3. When `lin_slope > 0` and the detector condition holds for the mode, the gain is `exp(gain - slope)`, with `slope = log(lin_slope)` (halved for `rms`). Inside the knee it is the Hermite curve.
4. The output is `src * level_in * (gain * makeup * mix + (1 - mix))`. The parenthesis is one `fmadd` in the reference, and in the port.

The Hermite interpolation uses the reference's contraction exactly: `ct2 = fmadd(3, p1, fmadd(-3, p0, -2*m0)) - m1`, `ct3 = fmadd(-2, p1, fmadd(2, p0, m0)) + m1`, and the result `fmadd(m0, t, fmadd(ct3, t3, ct2*t2)) + p0`. Every other operation is one IEEE double operation in C order. `log` and `exp` are the reference host's libsystem_m functions, reproduced in [darwin-libm](darwin-libm.md). V8's `Math.exp` disagrees with them on about 5% of arguments, which changed 9 to 20 of 29 framecrc lines of a 2-second f64 output in a mutation check.

Non-finite input samples are refused (`Non-finite acompressor input is not yet supported`). A non-finite output factor is refused when it first occurs (`acompressor gain is not finite; non-finite output is not implemented`). With in-range options and finite input, the compressor's `exp()` argument stays below the overflow bound.

## Evidence

- `tests/unit/audio-dynamics.test.ts`: exact parse results and refusal messages, including AVOption order, constants and bounds; `dbl` negotiation for every input and encoder format, capabilities, planning and reservations; bit-for-bit equality with an independent restatement of `compressor()`, which uses the exact BigInt FMA at the object code's `fmadd` sites, for 5 option sets × 1-3 channels × 4 frame splittings; chain execution from planar s16 with input ownership; refusal of non-finite, unstable, oversized and cancelled input.
- `tests/unit/darwin-libm.test.ts`: the libm port against recorded reference-host values (see [darwin-libm](darwin-libm.md)).
- `tests/differential/audio-dynamics.test.ts` against `.build/reference/ffmpeg`. The byte comparisons run only on darwin-arm64, the pinned reference (fmadd contraction and libsystem_m). The suite has 1,755 byte comparisons, half of them acompressor:
  - grid: 9 acompressor option sets (both modes, links and detections, knee 1/2.5/4/8, ratio 1–20, attack/release bounds, level_in 0.5–64, makeup 64, mix 0/0.25/0.5) on u8/s16/s32/f32/f64 raw input, 1–3 channels, into f64/f32/s16 framecrc (405 comparisons);
  - synthesized real audio: Native lavfi `sine` (beeps), pink `anoisesrc` and a two-channel speech-like `aevalsrc` envelope with pauses, at 8000/44100/48000 Hz, from s16 and f64 WAV, into s16 WAV files and f64 framecrc (shared with agate);
  - composed chains: `asetnsamples` splits before and after, `volume`/`aformat`/`apad`/`adelay` neighbours, acompressor and agate in series, output `-ss`/`-t`/`-to`/`-frames:a`, input `-ss`/`-t`, 8000/22050/96000 Hz, and empty input;
  - WAV/AIFF/raw files from raw and WAV input in every sample format;
  - refusals: Native's exit status beside ours (non-zero, nothing written, the expected message), for the forms listed above, plus the rate-conversion refusal.
- `tests/differential/audio-format-negotiation.test.ts`: the `['dbl']` list in the shared negotiation cases.

## Unsupported

FLAC input; `sidechaincompress`; expressions, SI/dB suffixes and option constants; fractional integer options; quoting/escaping; `enable`; runtime commands; generic filter options; automatic sample-rate conversion next to acompressor; non-finite samples or gains. Integer outputs above full scale by more than 32768× are refused by the shared converter, which native would clip. Double output is claimed only for the pinned darwin-arm64 reference host. Linux natives use glibc libm and do not contract on x86-64, so they produce different double bits.
