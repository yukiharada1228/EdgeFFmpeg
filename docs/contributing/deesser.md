# deesser audio filter

The bounded linear audio chain accepts `deesser` and `deesser=<options>`, adapted from `libavfilter/af_deesser.c` at the pinned commit (provenance and the MIT notice in `packages/avfilter/NOTICE-DEESSER`). It runs on the PCM CLI paths (WAV, AIFF, AU, W64, raw PCM, framecrc, a `-f lavfi` anoisesrc input) and through `AudioFilterChain.process`. FLAC input is refused before decoding.

```sh
npm run ffmpeg -- --root ./media -- -i /voice.wav -af 'deesser=i=0.6:m=0.4:f=0.7' -c:a pcm_s16le /out.wav
```

## Options

| Option | Type | Default | Range |
|---|---|---|---|
| `i` (intensity) | double | 0 | 0–1, on the 0.01 grid |
| `m` (max de-essing) | double | 0.5 | 0–1, on the 0.01 grid |
| `f` (frequency) | double | 0.5 | 0–1 |
| `s` (output mode) | `i` (input), `o` (output), `e` (ess) or 0–2 | `o` | |

Option syntax is libavfilter's (shorthand order `i`, `m`, `f`, `s`; expressions; constant names; `llrint` for `s`). `pow(i, 5)` and `pow(10.0, x)` (emitted as `__exp10`) come from the reference libm table, which covers `i` and `m` at every multiple of 0.01 (the doubles `k / 100`, as the decimal literals `0.00`–`1.00` parse); any other value is refused with `deesser requires libm pow(...)` / `exp10(...)`, `..., which is not tabulated from the reference platform` (see `docs/contributing/reference-libm.md`). `f` needs no libm. Out-of-range values (native 222), unparsable values (234), unknown options (8), surplus shorthand values (234), `enable` and the other generic options, and runtime commands are refused before output.

## Execution

`formats()` is native's `['dblp']` (`FILTER_SINGLE_SAMPLEFMT`); any channel count and layout is accepted, with one `DeesserChannel` state per channel (80 bytes each, in `reserve().stateBytes`) carried across frames. Frames keep their sizes and timestamps.

Per channel and frame the constants are `overallscale = rate < 44100 ? 44100 / rate : rate / 44100`, `intensity = pow(i, 5) * (8192 / overallscale)`, `maxdess = 1 / __exp10(((m - 1) * 48) / 20)` and `iirAmount = f * f / overallscale`. The sample loop is `filter_frame`'s with the reference object's contractions (`af_deesser.o`): `attackspeed = fma(sense, 1024, 7)`, `sense = fma(intensity*intensity, sense, 1)`, `1 - offset*iirAmount` as one fmsub, the IIR update `fma(iir, 1 - offset*iirAmount, sample*(iirAmount*offset))`, and the attack ratio `fma(ratio, attackspeed, sense) / (attackspeed + 1)`. The A/B branches alternate per sample with `flip`, as in C.

## Evidence

- `tests/unit/deesser.test.ts` (3 tests): parsing, the whole tabulated grid, refusals; the derived constants at rates on both sides of 44100 Hz; negotiation, layouts, reservations; output equal to a restatement of the C loop (exact multiply-adds) for 8 option sets at 8000/44100/96000 Hz, 1 and 3 channels, under 3 frame splittings (144 comparisons); format changes and cancellation.
- `tests/differential/deesser.test.ts` (3 tests) against the pinned macOS arm64 Native:
  - 459 raw PCM comparisons: 15 option sweeps (every mode, grid edges, odd `f`, expressions, shorthand) at 8000/22050/44100/48000/96000 Hz for f64 stereo, 5 sweeps for every other source format and 1/2/3 channels, and 34 points across the `i`/`m` grid into s16;
  - 48 framecrc comparisons: raw and WAV input, `asetnsamples` splits, two deessers in series, `volume`/`aformat` neighbours, input/output `-ss`/`-t`, `-frames:a`;
  - 9 refusals with native's status beside ours.

## Unsupported

`i`/`m` values off the 0.01 grid; FLAC input; `enable`; runtime commands. The arithmetic models the macOS arm64 reference; other platforms are not claimed.
