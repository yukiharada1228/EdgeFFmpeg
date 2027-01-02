# pan

`pan` (`packages/avfilter/src/audio/pan.ts`) remixes channels with per-input gains into a fixed output layout. It is a stateless `apply` registered through the [audio filter registry](audio-filter-registry.md), adapted from `libavfilter/af_pan.c` at FFmpeg commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8` (provenance in `packages/avfilter/NOTICE-PAN`). The matrix arithmetic is a port of swresample's custom-matrix path, `rematrixAudioFrame` and `mapAudioChannels` in `packages/swresample/src/rematrix.ts` (provenance in `packages/swresample/NOTICE-CUSTOM-REMATRIX`). swresample's automatic matrix generation (`remix.ts`, used by `-ac`) is unchanged.

pan is the first filter that changes the channel count and layout inside a chain. It declares the new `outputLayout` descriptor hook; see [Channel-changing steps](audio-filter-registry.md#channel-changing-steps).

## Syntax

`pan=<layout>|<out>=<gains>|<out><<gains>|…`, or keyed: `pan=args=<layout>|…`. `:` would start a second option; pan has none, so native fails with `No option name near '<rest>'`.

`av_strtok` splits on `|` and skips empty tokens, so `pan=stereo||c0=c1|` equals `pan=stereo|c0=c1`.

**Output layout** (`ff_parse_channel_layout`, which uses `av_channel_layout_from_string`):

| Form | Example | Layout |
|---|---|---|
| layout name | `stereo`, `5.1`, `5.1(side)`, `downmix` | that layout |
| channel list | `FL+FC`, `FL + FR+` | the mask of the names, which must be in native (increasing) order |
| described list | `2 channels (FL+FC)` | as a channel list; the count must match and `)` must end the string |
| channel count | `2c`, `6c` | the default layout for the count (`1`–`8`, `10`, `12`, `14`, `16`, `24`) |
| unordered count | `3C`, `3 channels` | an unspecified order with that count |
| mask | `3`, `0x7`, `07` | the mask (`strtoull` with base 0). A bare `2` is the mask `FR`, which is one channel |

**Definitions.** `<out>` is a channel name of the output layout (`FL`) or `c<n>` with `n` below the output channel count. `=` sets gains as given. `<` renormalizes the output: each gain is divided by the sum of the absolute gains over the input channels, unless that sum is within 1e-5 of zero.

Gains are `[<gain>[*]]<in>` terms joined by `+` or `-`. `<gain>` is a decimal number read by `sscanf("%lf")`. A missing gain is 1. The `*` is optional (`0.5c1` equals `0.5*c1`). Spaces are allowed around tokens. A term cannot start with a sign (`-c0` fails natively), but a number can (`c0+-0.5*c1`).

Inputs are either all named (`FL`, `SL`, …) or all numbered (`c0`…`c63`). Named inputs are renumbered against the input layout when pan is configured: a channel absent from the input is dropped silently. Numbered inputs at or beyond the input channel count are dropped too.

**Pure gains.** If every gain is 0 or 1 and each output uses at most one input, pan sets swresample's channel map instead of a matrix. Outputs without an input are silent (`0x80` for u8). Renormalization does not apply in this case.

## Supported inputs and layouts

- Sample formats: every format the chain carries, packed and planar: u8, s16, s32, flt, dbl, u8p, s16p, s32p, fltp and dblp. pan keeps the format. Its `formats()` is the full native list: pan's `query_formats` sets only channel layouts, so the sample format merges straight through the filter.
- Input layouts: `mono`, `stereo`, `unspecified` (the guessed default layout of three or more channels), `<n> channels` (an unspecified order from `-guess_layout_max`, where named inputs keep their channel ids as columns), and a WAV/W64 `WAVEFORMATEXTENSIBLE` mask under its native name (`5.1(side)`, `3.0(back)`, `2 channels (FL+FC)`). Up to 64 channels.
- Output: any native-order mask up to bit 31, or an unspecified order. On the PCM CLI path the output stream takes the layout. `framecrc` prints `#channel_layout_name` as native does. WAV and W64 write the mask (extensible unless mono or stereo, natively). An unspecified order writes no mask.

## Arithmetic

| Input format | swresample internal format | Matrix |
|---|---|---|
| u8, s16 (and planar) | s16p | Q15 integers |
| s32, flt (and planar) | fltp | float |
| dbl (and planar) | dblp | double |

These are swr_init's choices for an equal input and output format and rate with a custom matrix. The integer conversions in and out are exact; s32 goes through float with `llrintf` rounding and clipping on the way back.

swri_rematrix dispatches per output on its number of nonzero gains:

- **None**: silence.
- **One**: copied when the gain is exactly 1, otherwise `copy` (`gain*in`).
- **Two**: `sum2` (`c1*in1 + c2*in2`).
- **Three or more**: the generic loop, which accumulates `in*gain` from zero in input order.

One exception covers every output at once. With a stereo output, 5.1, 5.1(side) or 7.1 input, shared centre and LFE gains and zero cross terms, it uses the `mix6to2`/`mix8to2` kernels. These compute `t = in2*c2 + in3*c3` from row 0, then add each side's terms.

**s16p.** `copy`, `sum2` and the 6/8-to-2 kernels use the error-diffused Q15 coefficients (`lrintf` of the float-converted target, with the remainder carried along each row). They clip to int16 when any row's absolute sum exceeds 32768. The generic loop uses plain `lrintf(gain*32768)` and never clips. All of it wraps at 32 bits, as the C code does: `(x + 16384) >> 15` stored as int16.

**fltp/dblp.** The pinned arm64 reference contracts every `a*b + c` into `fmadd`/`fmla`: `sum2` is `fma(c1, in1, c2*in2)`, and the generic loop and the kernels chain `fma`. pan takes the backend's existing scalar profile, `createMediaBackend({remixArithmetic})` ('separate' by default, 'fused' for the contracted build; see [channel remix](channel-remix.md)). The CLI passes it to the chain as `arithmetic`. The differential test selects the profile with `tests/helpers/remix-profile.ts`. A non-finite float input sample is refused (`Non-finite rematrix input is not implemented`); it can only come from float or double input.

## Negotiation

pan works in the format it receives. A chain that contains pan negotiates through the native merge model (see [Sample-format negotiation](audio-filter-registry.md#sample-format-negotiation)), and pan is not transparent. If a later list could pull pan into a different sample type once an input trim moves the source merge, the chain refuses before output: `pan with <fmt> input requires unimplemented format negotiation`. An example is `pan,volume=0.5` on s16 input, where volume's `{flt,fltp}` merges into pan's list. `pan,aformat=s16` and `pan,volume=0.5` on float input stay in one type and run. pan never accepts automatic sample-rate conversion: `-ar` gives `pan with sample rate conversion is not implemented`.

## Refused

Native init errors carry native's message, without the `[Parsed_pan_0 @ …]` prefix. Native exits with 234 (EINVAL) or 176 (`AVERROR_PATCHWELCOME`, marked *):

- `pan filter needs a channel layout and a set of channel definitions as parameter`, `Channel layout not specified`, `Invalid channel layout '<s>'`;
- `af_pan supports a maximum of 64 channels. Feel free to ask for a higher limit.`*, for an output layout or an input above 64 channels;
- `Expected out channel name, got "<8 chars>"`, `Channel "<8>" does not exist in the chosen layout`, `Invalid out channel name "<8>"`, `Can not reference out channel <n> twice`, `Syntax error after channel name in "<8>"`;
- `Expected in channel name, got "<8>"`, `Can not mix named and numbered channels`, `Input channel id <id> is not supported`* (`AMBI`, `UNK`, `UNSD`), `Can not reference in channel <n> twice`, `Syntax error near "<8>"`;
- `Output channel layout '<n> channels (A+A)' is not supported`, swresample's refusal of a repeated output channel, which native reports when it configures pan;
- `No option name near '<rest>'`.

Native accepts these, but they are refused here before any output is opened:

- `Non-finite pan gains are not implemented` (`inf`, `nan`, `1e400`), and `Unsupported pan gain syntax: <rest>` for hexadecimal gains and an exponent without digits (`1e+c0`). C libraries consume those prefixes differently.
- `pan gains above 32768 in magnitude are not implemented`, and `Unsupported pan channel index: <token>` for ten or more digits.
- `Unsupported pan output layout: <s>`: custom orders (`FR+FL`), ambisonic layouts, `USR`/`AMBI`/`UNK`/`UNSD` or `@`-named list entries, and `<n> channels (…)` with non-canonical spacing. Also `pan output layouts with channels above bit 31 are not implemented: <s>` (`22.2`, `7.2.3`).
- `Quoted or escaped pan options are not implemented`, and `Unsupported pan option: <key>`.
- `pan input layout <name> is not implemented`: a layout name this port cannot map back to a mask.
- `pan channel mapping from <in> to <out> adds swresample's automatic matrix, which is not implemented`. These are pure gains that keep the channel count but change the layout. swresample then keeps the input layout and rematrixes it automatically after the map (or fails, as for `FL+FC`).
- `Channel conversion after a channel-changing filter is not implemented`: `-ac` with a count other than pan's, or with pan's count while pan's layout is not the default for it.
- FLAC input: `FLAC input to pan requires additional Native evidence`, because `flacInput` is not declared.
- `adpcm_ima_wav output after a channel-changing filter is not implemented`: pan before the adpcm_ima_wav encoder.

Data-dependent refusals (raised while processing, after output may have been opened; Native writes the non-finite samples):

- `Non-finite rematrix input is not implemented`: a non-finite float or double input sample.
- `Non-finite rematrix arithmetic is not implemented`: finite float or double input whose weighted mix overflows to infinity (for example `pan=mono|c0=2*c0+2*c1` on an f32 sample near 3e38).

Not reproduced: the `Degenerate coefficients while renormalizing` warning (the output is unchanged; the gains stay as given), and the verbose and info summaries (`o0 = …`, `Pure channel mapping detected`).

AIFF output with more than two channels used to write a channel bitmap where native writes a named `CHAN` tag for known layouts; the shared writer now writes the `ff_mov_write_chan` tag (see [AIFF support](aiff-support.md)), but the AIFF comparisons here still stop at two channels. As part of this work, the AIFF writer now omits `CHAN` for one- and two-channel output, as `aiffenc.c` does; before, it wrote a bitmap for a non-default two-channel mask.

## Evidence

`tests/differential/pan.test.ts` compares the CLI with `.build/reference/ffmpeg` (`-filter_threads 1`, `-cpuflags 0` on the arithmetic sweeps):

| Test | Scope | Comparisons |
|---|---|---|
| `matches native raw bytes for every spec on packed and planar u8/s16/s32/flt/dbl input` | 38 specs (downmix, upmix, swap, extraction, silence, renormalized, clipping and wrapping gains, every kernel, every output layout form) on 1/2/3/4/6/8-channel raw input, packed and through `aformat=<planar>`, five formats | 380 byte-exact |
| `matches native framecrc, WAV, W64, AIFF and AU headers and bytes, composed chains, time selection and an equal -ac` | containers; `asetnsamples` splits, `volume`/`aformat` neighbours, `apad`, two pans, upmix then downmix; output `-ss`/`-t`/`-frames:a` and input `-ss`/`-t`; f32/s16/s32 encoders; `-ac` restating pan's layout; pan then channelmap | 190 byte-exact |
| `renumbers named channels against WAV masks and unguessed layouts, and picks the 5.1/7.1 kernels on the input layout` | WAV 5.1(side), 5.1, hexagonal, 7.1, FL+FC and 3.0(back) inputs with named and numbered specs; `-guess_layout_max 0` | 17 byte-exact |
| `reports native init errors with native messages and refuses out-of-scope forms before output` | 31 native init failures (status and message), 14 refusals (native status recorded, no output file; one is adpcm_ima_wav after pan) | 45 |

`tests/unit/pan.test.ts` covers the parser (layout forms, definitions, exact messages), `panConfiguration` (renumbering, renormalization, refusals), the chain (output layout, widest channel count, negotiation for all ten formats, later constraints, reservations and configured formats), and ownership, allocation limits and cancellation. It compares 320 frames against an independent restatement of `filter_frame` through swresample, with BigInt 32-bit wrapping and both arithmetic profiles, and checks that frame splits give the same samples.

The byte comparisons ran on the darwin-arm64 reference, where the probed profile is 'fused'. Linux x86-64 was not run for this change: its x86 SIMD rematrix kernels are not modelled, and the 'separate' profile is covered only by the unit restatement.
