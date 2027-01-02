# replaygain audio filter

The bounded linear audio chain accepts `replaygain`, adapted from `libavfilter/af_replaygain.c` at the pinned commit (provenance in `packages/avfilter/NOTICE-REPLAYGAIN`). It runs on the PCM CLI paths (WAV, AIFF, AU, W64, raw PCM, framecrc, a `-f lavfi` anoisesrc input) and through `AudioFilterChain.process`. FLAC input is refused before decoding.

```sh
npm run ffmpeg -- --root ./media -- -i /track.wav -af replaygain -c:a pcm_s16le /copy.wav
```

## Options

replaygain has only the export options `track_gain` and `track_peak`, flagged read-only: native refuses setting them (exit 234), and so does the chain (`replaygain options track_gain and track_peak are read-only`). The pinned source sets no frame metadata and no side data; the results are the two log lines and the read-only options.

## Formats

`formats()` is native's `['flt']` (packed float); the constraint requires a stereo layout and one of the 20 `freqinfos` rates (192000, 176400, 144000, 128000, 112000, 96000, 88200, 64000, 56000, 48000, 44100, 37800, 32000, 24000, 22050, 18900, 16000, 12000, 11025, 8000 Hz). Native resamples any other rate and remixes any other layout implicitly; ours refuses before output (`replaygain does not support sample rate <rate>`, `replaygain requires a stereo layout`).

## Execution

`config_input` sets `min_samples = max_samples = sample_rate / 20`, so native regroups the stream into windows of `sample_rate / 20` samples (the last shorter) and passes them through unchanged. The step does the same (`reframeAudio`), declares the window as its packet effect (`count().packets.reframe`, `packetSpan(step, rate)`; `AudioFilterChain.outputPacketSamples` now takes the input rate so a rate-dependent span resolves) and reserves the window, its filtered copy, the 12000-slot histogram and the four 256-float histories.

Per window (`ReplaygainScanner.analyse`): `calc_stereo_peak` with C comparison semantics; `yule_filter_stereo_samples` and `butter_filter_stereo_samples` with float histories, the denormal reset of the last 20/4 entries, the 256-entry wraparound, and every term as `fma(hist_b, coeff_b, -(hist_a * coeff_a))` added to the running double (`af_replaygain.o`); `calc_stereo_rms` with each pair as the float32 `fmaf(l, l, r*r)` accumulated in order in double from `1e-16`; the slot `lrint(floor((fma(log10(sum / n), 10, 90) - 3) * 100))` clipped to [0, 11999]. `log10` is not tabulated (its argument depends on the signal): the slot is taken from JavaScript's `Math.log10` only when every result within four ulps gives the same slot, or the argument is an exact power of ten; otherwise the stream fails with `replaygain loudness window lies on a libm log10 rounding boundary, which is not reproducible` (both libms are within one ulp of the exact logarithm, so this only happens when the loudness lies within about 1e-12 of a slot boundary).

At the end of its input the scanner computes `calc_replaygain` (the 95th-percentile slot, `(float)(64.54 - i / 100.0)` clipped to [-24, 64]) and reports `track_gain = %+.2f dB` and `track_peak = %.6f` (C `printf` rounding: exact binary value, half to even) through the chain's `stepLog` ('frame' phase) to `AudioFilterProcessOptions.log` under the instance name `Parsed_replaygain_N`, which the PCM CLI path turns into two `filter-log` diagnostics `[Parsed_replaygain_N] track_gain = ...` (native prints them at info level with a `[Parsed_replaygain_N @ 0x...]` prefix). The summary is emitted before the last window is yielded, so a consumer that stops after the final frame still receives it. A configured input without frames still reports the empty-histogram summary (`track_gain = -24.00 dB`, `track_peak = 0.000000`) like native: the step declares `reportsAtEnd`, and the PCM path drains such a chain once when the muxer never pulled it.

Native prints the summary only when `request_frame` sees EOF. It does when the whole input reaches the filter (input `-t`/`-ss`, output `-ss`, an output `-t` beyond the end) and does not when the output ends well before the input (`-t 0.5`, `-frames:a 2` on a longer input), and neither do we. Near the end of the input (an output `-frames:a` one window short of the total) Native's threaded graph may already have drained and logs while ours does not; that case is not claimed.

## Evidence

- `tests/unit/replaygain.test.ts` (3 tests): `%+.2f`/`%.6f` formatting including halfway cases; `calc_replaygain` percentiles and clipping; slot computation, the exact-power case and refusal on rounding boundaries; rates, negotiation, window packet plans, reservations and refusals; the scanner equal to a restatement of the C filters for 44100 Hz, the pass-through windows, timestamps and the summary order under 3 frame splittings.
- `tests/differential/replaygain.test.ts` (3 tests) against the pinned macOS arm64 Native:
  - 36 framecrc windows plus summaries: every one of the 20 rates for f32 input and 4 rates for u8/s16/s32/f64 input;
  - 17 framecrc plus summary comparisons: silence, full scale, gain clipping at both ends, WAV input, `asetnsamples` before and after, two scanners in series, neighbours, input `-t`/`-ss`, output `-ss`, and output `-t`/`-frames:a` with and without a summary;
  - 4 refusals with native's status beside ours.

## Unsupported

Rates outside `freqinfos`; non-stereo input; FLAC input; setting the read-only options; a summary for output limits that end close to the input's end. The arithmetic models the macOS arm64 reference; other platforms are not claimed.
