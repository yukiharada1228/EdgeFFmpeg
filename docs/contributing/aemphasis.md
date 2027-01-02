# aemphasis audio filter

The bounded linear audio chain accepts `aemphasis` and `aemphasis=<options>`, adapted from `libavfilter/af_aemphasis.c` at the pinned commit (provenance in `packages/avfilter/NOTICE-AEMPHASIS`). It runs on the PCM CLI paths (WAV, AIFF, AU, W64, raw PCM, framecrc, a `-f lavfi` anoisesrc input) and through `AudioFilterChain.process`. FLAC input is refused before decoding.

```sh
npm run ffmpeg -- --root ./media -- -i /vinyl.wav -af 'aemphasis=type=riaa:mode=reproduction' -c:a pcm_f32le /flat.wav
```

## Options

| Option | Type | Default | Range |
|---|---|---|---|
| `level_in`, `level_out` | double | 1 | 0–64 |
| `mode` | `reproduction`, `production` or 0–1 | `reproduction` | |
| `type` | `col`, `emi`, `bsi`, `riaa`, `cd`, `50fm`, `75fm`, `50kf`, `75kf` or 0–8 | `cd` | |

Option syntax is libavfilter's (shorthand `level_in`, `level_out`, `mode`, `type`). Every type and mode is implemented. Out-of-range values (native 222), unparsable values (234), unknown options (8), surplus shorthand values (234), `enable` and the other generic options (native declares `TIMELINE_GENERIC` and slice threads), and runtime commands (`process_command`) are refused before output.

## Sample rates

`config_input` calls `__sincos_stret`, `hypot` and (FM-KF types) `pow` on values derived from the sample rate. Their results come from the reference libm table (`docs/contributing/reference-libm.md`), which covers all 18 type/mode pairs at 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000, 176400 and 192000 Hz. The step's format constraint computes the curve at the stream's rate, so any other rate is refused before output (`aemphasis requires libm ..., which is not tabulated from the reference platform`); native accepts every rate.

## Execution

`formats()` is native's `['dblp']`; any channel count and layout is accepted, with four state doubles per channel (`s->w`, 32 bytes per channel in `reserve().stateBytes`) carried across frames. Frames keep their sizes and timestamps.

`aemphasisCurve` reproduces `config_input` against the reference object (`af_aemphasis.o`): the corner frequencies `i`, `j`, `k` after `*= 2 * M_PI` are the constants clang folds into per-type tables (read from the object; the unit test re-derives them from the time constants at run time), the pole/zero polynomials use its fmadd/fmsub chains (`fma(ikt, t, fma(2k, t, fma(2i, t, 4)))` and so on), `freq_gain` evaluates both `hypot` arguments with its contractions (`fma(a2, zr*zr - zi*zi, fma(a1, zr, a0))`, `-fma(a1, sin, zr*2a2*sin)`), `set_highshelf_rbj` and `set_lp_rbj` follow their compiled order. `biquad_process` is `tmp = fms(w2, b2, fms(w1, b1, n))`, `out = fma(w2, a2, fma(tmp, a0, w1*a1))`; with the brickwall (types 0–6) the first pass applies `level_in` and the second `level_out`, exactly as `filter_channels` (the `* 1.` factors are dropped by the compiler and are identities).

## Evidence

- `tests/unit/aemphasis.test.ts` (3 tests): parsing and refusals; `aemphasisCurve` equal to a restatement of `config_input` written from the C source (corner frequencies computed from the time constants, exact multiply-adds) for all 252 rate/type/mode combinations, rate refusals; negotiation and reservations; output equal to a restatement of `biquad_process` for 8 option sets at 8000/44100/192000 Hz on 3 channels under 3 frame splittings (72 comparisons); format changes and cancellation.
- `tests/differential/aemphasis.test.ts` (3 tests) against the pinned macOS arm64 Native:
  - 490 raw PCM comparisons: every type and mode at all 14 tabulated rates (252), and 7 option sets (levels, shorthand, expressions, both biquad paths) from u8/s16/s32/f32/f64 with 1/2/3 channels at 22050/48000 Hz, s16 stereo also into f32 and s16;
  - 48 framecrc comparisons: raw and WAV input, `asetnsamples` splits, reproduction after production, `volume`/`aformat` neighbours, input/output `-ss`/`-t`, `-frames:a`;
  - 9 refusals with native's status beside ours.

## Unsupported

Sample rates outside the table; FLAC input; `enable`; runtime commands. The arithmetic models the macOS arm64 reference; other platforms are not claimed.
