# ebur128 and loudnorm

`ebur128` (Native `libavfilter/f_ebur128.c`, audio output only) measures EBU R128 loudness and passes audio through. `loudnorm`
(`libavfilter/af_loudnorm.c` with the BS.1770 meter of `libavfilter/ebur128.c`) normalizes loudness, in its dynamic mode at 192 kHz.
Typical invocations are `ffmpeg -i in.wav -af ebur128=peak=true -f null -`, the two-pass `-af loudnorm=print_format=json -f null -`
followed by `-af loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=...:measured_LRA=...:measured_TP=...:measured_thresh=...`, and the single
pass `-af loudnorm,aresample=48000`. The modules are `packages/avfilter/src/audio/ebur128.ts`, `loudnorm.ts` and `libebur128.ts`, with
one registry line per filter. Provenance is in `packages/avfilter/NOTICE-EBUR128` and `NOTICE-LOUDNORM`; the libm reproductions they
need are in `darwin-libm.ts` ([darwin-libm](darwin-libm.md)). The GitHub issue is #83.

## Paths

Both descriptors are stream steps that declare `clock` and `retime` (like aresample), so the PCM WAV and raw PCM CLI path feeds them
Native frame boundaries, runs a silent planning pass, and muxes the frames they emit as they come. Both log (`logs: 'frame'` for ebur128,
`'uninit'` for loudnorm): the planning pass forwards no `log`, so each line is printed once. The library chain API
(`compileAudioFilterChain(...).process()`) runs them directly and returns ebur128's `lavfi.r128.*` metadata on `AudioFrameData.metadata`.
The timed video backend, `-filter_complex` and FLAC input refuse them.

Because they declare `clock`, a chain may combine them only with stateless steps and other clock steps (atrim, asetpts, aresample, each
other): `-af highpass=f=100,ebur128` is refused (`ebur128 with the highpass filter is not implemented`). Both log, so output
`-t`/`-to`/`-frames` limits are refused, as for volumedetect: Native's filters see frames past the output trim.

## Log lines

Lines are `filter-log` diagnostics `[Parsed_<name>_<index>] <message>`, as for [volumedetect and silencedetect](volumedetect-silencedetect.md).
Native builds ebur128's frame line from several `av_log` calls; the message is the whole line. Multi-line messages stay one message with
embedded newlines, exactly as the single `av_log` call prints them after its prefix:

- ebur128's `Summary:` block (ten lines, three more per peak section), printed at uninit when the real graph was configured (also for an
  empty input; not for fg_create's parsed probe graph, whose `nb_channels` is 0);
- loudnorm's statistics, `av_log("\n%s", stats)`: the message starts with a newline, so the rendered first line is `[Parsed_loudnorm_0] `
  followed by the json or summary lines.

The differential test rebuilds the same messages from Native's stderr (with the ` @ 0x...` address masked) and compares them in order.
The CLI runs at Native's default `info` level: ebur128's frame lines print when `framelog` resolves to info (the default without
metadata). `framelog=verbose`, or `metadata=1` without `framelog=info`, logs at verbose level, which Native does not print by default;
the candidate prints nothing then, and `init()`'s verbose `EBU +9 scale` line is never printed. Lines share the diagnostics retention cap:
ebur128 prints ten lines per second of input, so long inputs need a larger `maxBufferBytes` (the launcher's 64 KiB keeps about 240).

## ebur128

Options: `video` (1 is refused: the drawn graph needs the CGA/VGA bitmap fonts, and Native's `-af` refuses its second pad anyway),
`size`, `meter`, `gauge` and `target`/`scale` (accepted; `target` and `scale` shape the log line), `framelog` (quiet, info, verbose or any
integer, `init()` resetting other values), `metadata`, `peak` (AV_OPT_TYPE_FLAGS: `none`, `sample`, `true`, combined with `+` and `-`, or an
expression), `dualmono`, `panlaw`, and the read-only exports `integrated`, `range`, `lra_low`, `lra_high`, `sample_peak`, `true_peak`, which
`av_opt_set` refuses with EINVAL. The option parser of the audio sources gained the flags, image-size and read-only rules.

The filter works in packed dbl. It consumes whole frames, or 100 ms frames (`ff_inlink_consume_samples(rate/10, rate/10)`) with metadata
or true peaks; a frame assembled from several takes the first one's timestamp advanced past the samples already taken. Per sample it runs
the pre-filter and RLB biquads and keeps the 400 ms and 3 s sums as f_ebur128.o does (`sum += bin - cache`, fused biquad updates). Every
`rate/10` samples it computes the momentary and short-term loudness (weighted channel sums, `-0.691 + 10*log10(power)` as one fma), the
integrated gate over the 8001-bin histogram (`gate_update`, the fused sum of `count * energy`) and LRA (the integer `10*nb_powers` and
`95*nb_powers` products, `fma(x, 0.01, 0.5)` and `fcvtzu`), sets the metadata (`%.3f`, peaks linear) and prints the line (`%-10s` time,
`%6.1f` values, `%5.1f` peaks in dBFS). The sample-peak line shows the peak of the whole current frame, as Native computes it at the frame
start, so frame boundaries matter and the CLI keeps Native's. Channel weights come from the layout: LFE 0, back, side, top-back and
surround-direct channels 1.41; a layout without a native channel order (`<n> channels`) is refused.

True peaks oversample to 192 kHz through `SwrContext` with default options in dbl (`swr_convert` into a 19,200-sample buffer per 100 ms
frame, never flushed), as the filter calls swresample.

## loudnorm

Options: `I`/`i`, `LRA`/`lra`, `TP`/`tp`, `measured_I`/`measured_i`, `measured_LRA`/`measured_lra`, `measured_TP`/`measured_tp`,
`measured_thresh`, `offset`, `linear`, `dual_mono`, `print_format` (none, json, summary). `stats_file` without `print_format` fails as in
Native (EINVAL); with one it is refused (it writes a host file or stdout). `init()` chooses linear mode when `linear=1`, all four
measured values are given (`measured_TP != 99`, `measured_thresh != -70`, `measured_LRA != 0`, `measured_I != 0`), the measured true peak
plus the gain stays at or below `TP` and the measured LRA at or below `LRA`; `offset` then becomes the gain.

Dynamic mode requires 192 kHz on both links. Native negotiates an automatic aresample on the first link that cannot take it: for loudnorm
first in the chain, right after the source, converting the source format and rate in one swr (internal fltp for s16/s32/flt input, dblp
for dbl). `stream()` reproduces it with aresample.ts's `resampleAudio` and the default options, so the resampler follows the CPU profile:
NEON float kernels by default, C under `-cpuflags 0`, both as Native. Anywhere else the conversion would sit earlier in Native's chain
(behind stateless filters too), so the new descriptor hook `automaticInputRate` refuses loudnorm after any step whose fixed output rate is
not 192 kHz; `aresample=192000,loudnorm` is accepted. Input `-ss`/`-t`/`-to` are refused when the input rate differs, because Native
trims after that conversion. Linear mode keeps the input rate and needs no conversion.

The processor ports `filter_frame` literally: the first 3 s (`frame_size(rate, 3000)`, made even) fill the lookahead buffer, the first
short-term loudness sets all thirty gains and the first 100 ms leave through the true-peak limiter; each later 100 ms frame interpolates
the two Gaussian-smoothed gains (`fma(n/nb, next - gain, gain)`), updates the gain from the short-term and integrated loudness of the input
meter (`exp10((env_global + env_shortterm)/20)`, the LRA clamp, the `above_threshold` ramp by 1.0058), and runs the limiter (attack,
sustain and release envelopes as fused multiply-subtracts, `detect_peak`'s 12-sample lookahead, the final clamp to the ceiling). At the
end, `flush_frame` sends the remaining 2.9 s through `FINAL_FRAME` as one frame. Output frames keep Native's sizes and timestamps: the
first 100 ms, whole 100 ms frames, a shorter last input frame, then the 2.9 s flush frame, which takes the next 100 ms slot of the
timestamp queue. An input shorter than 3 s switches to linear mode with the gain from its integrated loudness and sample peak (a silent
short input yields NaN samples, as in Native). The Gaussian weights are the 21 constants the compiler folded; they equal
`init_gaussian_filter` computed with the host's `exp`.

The statistics print at uninit for `print_format=json` (`%.2f`, `%+.2f` for the output true peak) and `summary` (`%+6.1f`, `%6.1f`),
whenever the filter was configured (also for an empty input, with `-inf` loudness).

`-ar` after loudnorm is refused (`loudnorm with sample rate conversion is not implemented`); `-af loudnorm,aresample=48000` is the same
Native graph (the automatic and the explicit aresample use the same default options) and is byte-exact. dbl output into an integer
encoder needs `-cpuflags 0`, as for every float-to-integer conversion of the PCM path.

## libebur128

`Ebur128State` ports `libavfilter/ebur128.c` for one state: the cascaded pre/RLB filter as one fifth-order direct form
(`fmsub` chain for the recursion, `fmadd` chain for the output; the polynomial products as ebur128.o evaluates them), the 3 s ring rounded
up to 100 ms, gating blocks every 100 ms after the first 400 ms, short-term blocks every second after the first 3 s, the 1000-bin energy
histograms (`__exp10` boundaries and centres), the relative threshold (vectorised, separate multiply and add), the gated sum (blocks of
eight unfused, the rest fused), short-term loudness and the Tech 3342 loudness range. The channel map is positional (L R C unused Ls Rs;
four and five channels have their own maps), Ls/Rs weigh 1.41 and a dual-mono channel counts twice.

## Memory

loudnorm's dynamic mode holds the 3 s lookahead, the 210 ms limiter buffer and two BS.1770 states (each a 3 s ring) at 192 kHz: about
14 MB per channel, declared as filter state. The PCM plan requires each step's state to fit `maxBufferBytes`, so stereo loudnorm needs
`maxBufferBytes` of at least 32 MiB (the differential suite runs with 64 MiB); smaller budgets refuse it with `resource-budget` before
output. ebur128 holds its 3.4 s of squared samples and, with true peaks, the swresample buffers.

## Evidence

`tests/differential/ebur128-loudnorm.test.ts`, byte-exact against the pinned reference on darwin-arm64:

- ebur128: 4,021 messages over 150 rows (ten option sets: every peak mode, dual mono with a pan law, the relative scale with another target,
  metadata with and without info logging, quiet and verbose framelog, the video-only options) on mono/stereo/5.1/5.1(side)/4.0 input in
  s16, s32, f32, f64 and u8 WAV at 8 to 192 kHz, raw input, 1.5 s of silence, empty, one-sample and 13 s inputs;
- 952 messages over 34 rows of passthrough bytes: framemd5 with 100 ms and whole frames, WAV in f32/f64/s16, raw output, stateless and
  converter neighbours, input time options and `-ac 1`;
- loudnorm: 70 messages over 80 rows (eight option sets: defaults, targets, a limiting ceiling, linear mode from measured values, measured
  values with dynamic mode, `linear=0`, `offset` with `dual_mono`, no statistics) on ten inputs with pcm_f64le output (NEON resampler);
- 75 messages over 15 rows: s16 framemd5 under `-cpuflags 0`, `loudnorm,aresample=48000` and `aresample=44100:osf=s16`, 13 s, 4.0, 96 kHz s32
  and 192 kHz inputs, `aresample=192000,loudnorm`, linear mode with a later gain, loudnorm measured by ebur128, input time options at
  192 kHz;
- lavfi.r128.* metadata and loudnorm output samples through the library chain API against Native's `ametadata=mode=print` and framemd5;
- 20 option errors with Native's statuses, 15 refusals of Native-valid forms, the CLI launcher, the timed video backend, `-filter_complex`
  and the buffer budget.

`tests/unit/ebur128-loudnorm.test.ts` checks the four libm reproductions against recorded host values, a naive BS.1770 restatement
(integrated loudness, relative threshold, short-term loudness, LRA and sample peaks over six layouts and rates with uneven chunks), the EBU
Tech 3341 1 kHz stimulus at -23 LUFS, a restated momentary/short-term metadata stream, the option parsers and linear-mode decision, the
folded Gaussian weights, `frame_size`, and the processor's sample counts, timestamps and ceiling. The shared negotiation test
(`tests/differential/audio-format-negotiation.test.ts`) now covers 39,900 cases, with ebur128 and linear-mode loudnorm.

No workerd, production Cloudflare or linux-x64 evidence.
