# channelsplit

`channelsplit` splits one audio stream into one mono stream per selected channel. It is adapted from `libavfilter/af_channelsplit.c` at FFmpeg commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`; provenance is in `packages/avfilter/NOTICE-CHANNELSPLIT`.

It has several output pads, which the [audio filter registry](audio-filter-registry.md) cannot express (see its [contract limits](audio-filter-registry.md#contract-limits)). So it is not registered there. Instead it has three parts:

| Part | File | Role |
|---|---|---|
| filter | `packages/avfilter/src/audio/channelsplit.ts` | `parseChannelSplit` (options and init), `channelSplitFormat` (query_formats), `splitAudioFrame` (filter_frame), `channelSplitFrames` (activate as a stream) |
| layout parser | `packages/avutil/src/channel-layout-parse.ts` | `parseChannelLayout`, a scoped `av_channel_layout_from_string` (pan and the audio graph filters keep their own scoped parsers in `audio/pan.ts` and `audio-graph/layout.ts`; unifying them is follow-up work) |
| CLI binding | `packages/avformat/src/complex-channelsplit.ts` | `-filter_complex`/`-lavfi` graphs naming `channelsplit`, each output pad mapped to its own file |

## Syntax

`channelsplit[=<channel_layout>[:<channels>]]`, or keyed: `channel_layout=<layout>:channels=<layout>|all`. The defaults are `stereo` and `all`. A later option replaces an earlier one. Options apply in command order, so an unknown option or an unparsable `channel_layout` fails before init looks at `channels`.

Both options take any string `av_channel_layout_from_string` accepts and this port models:

| Form | Example | Result |
|---|---|---|
| layout name | `5.1`, `quad`, `downmix` | native mask |
| channel list | `FL+FR`, `FR+FL`, `FC+FC`, `FL+FR+` (one trailing `+`) | a native mask when the ids ascend, otherwise a custom order |
| described list | `2 channels (FL+FR)` | as a list, and the count must match |
| mask | `3`, `0x3F`, `060` (strtoull base 0) | native mask |
| default count | `6c` | the default layout for that count |
| unordered count | `6C`, `6 channels` | unordered |

With `channels=all`, the pads are the `channel_layout` channels in order. Otherwise they are the `channels` channels in their order, custom orders and duplicates included. Each pad is named after its channel (`av_channel_name`). Each output layout is the canonical mono layout of the channel: `FC` is `mono`, and any other channel is `1 channels (<name>)`. A WAV output then writes a `WAVEFORMATEXTENSIBLE` header with that one-bit mask.

## CLI

```sh
ffmpeg -f s16le -ar 48000 -ac 6 -i /in.raw \
  -filter_complex 'channelsplit=channel_layout=5.1[FL][FR][FC][LFE][BL][BR]' \
  -map '[FL]' /fl.wav -map '[FR]' /fr.wav -map '[FC]' /fc.wav \
  -map '[LFE]' /lfe.wav -map '[BL]' /bl.wav -map '[BR]' -f s16le /br.raw

ffmpeg -i /in.wav -filter_complex 'channelsplit=channel_layout=5.1:channels=FC+LFE[c][l]' \
  -map '[c]' /c.wav -map '[l]' /l.wav
```

What is accepted:

- One graph with exactly one `channelsplit`. An instance name (`channelsplit@x`) is allowed. The input is unlabeled, or `[0]`, `[0:0]`, `[0:a]` or `[0:a:0]`.
- One input: raw PCM (`-f s16le -ar … -ac …`, with `-guess_layout_max`), or any registered PCM demuxer (WAV, W64, AIFF, …) detected or declared.
- Outputs: every pad labeled, and each output file has exactly one `-map '[label]'`. The format is `wav`, `framecrc` or a raw PCM format, chosen by `-f` or the extension. The codec is any PCM codec whose sample format is the input's (`pcm_s24le` for `s32`, `pcm_mulaw` for `s16`, and so on). `-bitexact`, `-fflags +bitexact`, `-vn`/`-sn`/`-dn`, `-y`, `-n` and `-hide_banner` are accepted.
- Every refusal happens before any output is opened. The outputs then publish together, like the complex rawvideo path.

Execution: each input packet is decoded and converted to the planar working format. Every output gets the packet's channel as a mono frame with the same sample count and timestamp, encoded with its own codec, through one bounded queue per output. End of input closes every output. `framecrc` regroups to the native input packet span.

## Negotiation

The filter format list is `ff_planar_sample_fmts()`, and the input link is pinned to `channel_layout`.

| Input | Working format |
|---|---|
| u8 / s16 / s32 / flt | u8p / s16p / s32p / fltp |
| u8p / s16p / s32p / fltp / dblp (API) | itself |
| dbl | refused: native picks s64p, as with [channelmap](channelmap.md) |

The input layout must be `channel_layout`. An unknown layout with the same channel count is also accepted: native merges it unconverted, as shown with `-guess_layout_max 0` for stereo and 5.1. Any other known layout would be remixed implicitly by native, so it is refused. This includes a stereo input under `channel_layout=5.1`, and 5.1 under `5.1(side)`.

There is no arithmetic. Outputs copy planes. Native aliases one buffer for every output. Here a plane selected by more than one output is copied, so no two output frames share storage.

## Errors

Native failures carry native's text and exit status:

| Case | Message | Status |
|---|---|---|
| channel not in `channel_layout` | `Channel name 'SL' not present in channel layout '5.1'.` | 234 |
| unordered `channels` (`2C`) | `Channel name 'NONE' not present in channel layout 'stereo'.` | 234 |
| unparsable `channels` (`XX`, empty) | `Error initializing filters: channelsplit channels "XX" is not a channel layout` (native prints only `Error initializing filters`) | 234 |
| unparsable `channel_layout` | `Unable to parse "channel_layout" option value "foo" as channel layout` | 234 |
| unknown option | `Error applying option 'bogus' to filter 'channelsplit': Option not found` | 8 |
| extra positional value | `No option name near 'x'` | 234 |
| pad not mapped | `Filter 'channelsplit' has output 1 (b) unconnected` | 234 |
| unknown or reused `-map` label | `Output with label 'x' does not exist in any defined filter graph, or was already used elsewhere.` | 234 |
| input file index other than 0 | `Invalid file index 1 in filtergraph description ….` | 234 |

Native accepts the following, but this port refuses them with exit status 1:

- an input layout other than `channel_layout` (see above), and dbl input;
- output codecs that convert the sample format (`channelsplit output codec pcm_f32le converts s16 to flt, which is not implemented`);
- unlabeled output pads, which native auto-maps to the first output file;
- output and input time or frame options (`-ss`, `-t`, `-to`, `-frames`), and other options;
- a custom-order, unordered or ambisonic `channel_layout`; `USR`/`AMBI`/`UNK`/`UNSD` ids; named custom channels (`FL@left`);
- any other filter in the graph (`Complex audio graphs implement only channelsplit; unsupported filter: <name>`), and more than one `channelsplit`;
- muxers other than wav, framecrc and raw PCM; non-PCM input (FLAC, IMA ADPCM);
- `-af channelsplit=channels=FR`, a single-output simple graph. The linear audio chain keeps the channel count, so it still reports `Unsupported audio filter: …`.

## Recombination gap

`amerge` and `join` have their own complex audio path (`packages/avformat/src/complex-audio.ts`, see `filter.amerge`/`filter.join`), but the channelsplit binding owns every graph that names `channelsplit` and refuses other filters in it. So a graph that splits and recombines (`channelsplit…;[FL][FR]…join=…`) is refused. The differential test instead checks the recombination at the data level. It re-interleaves the split outputs and compares them with native's `join=inputs=6:channel_layout=5.1` and `amerge=inputs=6` output for u8, s16, s32 and f32. They are byte-identical, and the CLI's refusal of the combined graph is asserted.

## Evidence

- `tests/differential/channelsplit.test.ts` runs against `.build/reference/ffmpeg` with `-filter_threads 1`:
  - **raw bytes:** 252 output files. Every output of every default layout from mono to 7.1, in u8, s16le, s24le, s32le, f32le, s16be and mulaw.
  - **forms:** 63 WAV files. Covers channel subsets, custom orders, duplicates, every layout string form in both options, positional, keyed, reordered and quoted options, instance names, the four input bindings, whitespace, and the default options on stereo.
  - **headers and muxing:** 115 files. WAV headers for six formats, including extensible one-bit masks. framecrc packets and `#channel_layout_name` for seven formats. WAV inputs: extensible 5.1, plain six channels (guessed), 5.1(side) and 96 kHz. Unknown layouts with `-guess_layout_max 0`, empty input, and mixed wav/raw/framecrc outputs in one command.
  - **recombination:** 24 split outputs, re-interleaved against native `join` and `amerge` (8 native runs), plus 8 CLI refusals of the combined graph.
  - **refusals:** 28 cases. Each records native's exit status and asserts our message and status. Where native fails, it also checks native's stderr text, and it checks that no output file exists.
- `tests/unit/channelsplit.test.ts` covers:
  - 45 `av_channel_layout_from_string` cases, with an independently written expected table, and 9 unmodelled forms;
  - option defaults, pads, sources and layouts;
  - every init failure with its text and status;
  - negotiation for nine formats;
  - `splitAudioFrame` against a naive de-interleave for nine formats and three channel selections, with no aliasing and the input untouched;
  - null timestamps, wrong channel counts, budget and cancellation;
  - the stream form and its EOF;
  - routing;
  - an end-to-end CLI split;
  - 19 command refusals (budget, queue count, `-n`, cancellation) with no output published.

Copies only, so there are no float-sensitive or platform-sensitive cases. This evidence was recorded on darwin-arm64.

## Execution paths

| Path | Status |
|---|---|
| direct API (`splitAudioFrame`, `channelSplitFrames`) | implemented |
| CLI `-filter_complex`/`-lavfi` (Node and Workers backends share `createMediaBackend`) | implemented within the scope above; the Workers suite was not run for this change |
| linear `-af` chain, FLAC helpers, checkpointed audio pipeline, timed/actor video paths | not applicable. These are single-output, constant-channel paths, so channelsplit is refused there |
