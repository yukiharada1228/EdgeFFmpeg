# anoisesrc audio source

`-f lavfi -i anoisesrc=<options>` generates noise as `libavfilter/asrc_anoisesrc.c` does at the pinned commit (provenance in `packages/avfilter/NOTICE-ANOISESRC`), including its `av_lfg_init`/`av_lfg_get` generator. The generator is also available as `anoisesrcFrames(step, options)` from `@edge-ffmpeg/avfilter`.

```sh
npm run ffmpeg -- --root ./media -- -f lavfi -i 'anoisesrc=d=2:c=pink:s=42:a=0.5' -c:a pcm_s16le /pink.wav
npm run ffmpeg -- --root ./media -- -t 1 -f lavfi -i 'anoisesrc=c=brown:s=7' -af deesser=i=0.5 /brown.wav
```

## Options

| Option | Aliases | Type | Default | Range |
|---|---|---|---|---|
| `sample_rate` | `r` | int | 48000 | 15–2147483647 |
| `amplitude` | `a` | double | 1 | 0–1 |
| `duration` | `d` | duration (`av_parse_time`) | 0 (infinite) | ≥ 0 |
| `color` | `colour`, `c` | `white`, `pink`, `brown`, `blue`, `violet`, `velvet` or 0–5 | `white` | |
| `seed` | `s` | int64 | -1 (random) | -1–4294967295 |
| `nb_samples` | `n` | int | 1024 | 1–2147483647 |
| `density` | | double | 0.05 | 0–1 |

Option syntax is libavfilter's (shorthand `sample_rate`, `amplitude`, `duration`, `color`, `seed`, `nb_samples`, `density`). `seed=-1` draws a random 32-bit seed from the platform's cryptographic source, as `av_get_random_seed` does, so such output is not reproducible (natively neither).

## Execution

`config_props` is followed exactly: `av_lfg_init(seed)` expands the seed with MD5 into state words 8–63 (words 0–7 stay zero as in the zeroed context), the sample count is `av_rescale(duration, sample_rate, AV_TIME_BASE)` (nearest, halves away from zero), velvet's thresholds are `amplitude * density` and `amplitude`. Each frame has `nb_samples` mono doubles (the last one shorter) with pts counted in samples: `white = amplitude * (2 * (lfg / 0xffffffff) - 1)`, then the colour filter with the reference object's contractions (`asrc_anoisesrc.o`): each pink pole is `fma(decay, buf, white * c)`, each blue pole `fma(c, white, buf * -decay)`, the sum adds `buf[0..6]` in order and fuses `white * 0.5362`; brown is `fma(white, 0.02, buf) / 1.02`; violet is `fma(white, -0.02, buf) / -1.02` (clang negates both operands under `-fno-signed-zeros`, which yields -0 for silence); velvet is `sign(white) * amplitude * (|white| < threshold)`.

On the CLI (`packages/avformat/src/lavfi-noise-source.ts`), a single `-f lavfi` input whose graph is exactly one `anoisesrc` is served to the PCM path as a virtual raw f64le mono input — the lavfi device's `pcm_f64le` stream — read in packets of `nb_samples`, so frame boundaries, timestamps and output framing match the device's frames. The virtual source generates on demand (sequential reads continue the generator, an earlier offset restarts it). Filters (`-af`), output time selection, frame limits, encoders and containers then work as for any raw PCM input.

Refused before output: an infinite source without an input `-t` (native runs forever unless an output limit stops it); input `-ss`/`-to` (native cannot seek the device and trims decoded frames, keeping the source's frame boundaries); a second input beside an anoisesrc lavfi input; any other lavfi graph (`sine`, chains, several filters) is not taken by this route and falls through to the other lavfi routes (the video sources) or their refusal; out-of-range and unparsable options (native 222/234), unknown options (8), `enable` and the other generic options.

## Evidence

- `tests/unit/anoisesrc.test.ts` (4 tests): parsing of every option, alias, colour and duration form; `LaggedFibonacci` against a restatement using node:crypto MD5 for 7 seeds × 5000 draws; every colour at 4 amplitude/density/seed sets against a restatement of the C filters (exact multiply-adds), frame sizes, pts, duration rounding, infinite sources, allocation limits and cancellation; the virtual source's random-access reads, the input `-t` bound and the CLI refusals.
- `tests/differential/anoisesrc.test.ts` (3 tests) against the pinned macOS arm64 Native:
  - 64 comparisons (raw f64 and framecrc) over 32 sources: every colour at seeds 0, 1 and 4294967295, amplitudes 0–1, sample rates 15–192000 Hz, `nb_samples` 1–4096, velvet densities 0–1, duration forms (`250ms`, `123456us`), shorthand and expressions, and a duration shorter than one sample;
  - 10 comparisons: infinite sources bounded by input `-t`, output `-ss`/`-t`/`-frames:a`, WAV, s16le and AU outputs, and `deesser`, `aemphasis`, `asetnsamples`, `volume` and `aformat` after the source;
  - 12 refusals with native's status beside ours.

## Unsupported

Other lavfi graphs; infinite sources without input `-t`; input `-ss`/`-to`; `-filter_complex` sources. The arithmetic models the macOS arm64 reference; other platforms are not claimed.
