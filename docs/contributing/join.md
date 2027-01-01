# join audio filter

`join` joins the channels of N audio streams into one output layout. It runs only in complex audio graphs (`-filter_complex`/`-lavfi` and `compileAudioFilterComplex`); the runtime, negotiation, CLI scope, refusals and evidence are described in [complex audio filter graphs](audio-filter-graph.md). Provenance: `packages/avfilter/NOTICE-JOIN` and `packages/avfilter/NOTICE-AUDIO-GRAPH`; source `packages/avfilter/src/audio-graph/join.ts`.

## Scope

Options `inputs`, `channel_layout` (native-order layouts), `map` (`in.ch-OUT`, channel indices or names); unmapped channels follow the native matching/any-unused guessing. Planar output. Refused: custom, unordered and ambisonic layouts, USR/AMBI channel names, non-decimal indices, inputs with different rates.

## Evidence

`tests/unit/audio-multi-input.test.ts` and `tests/differential/audio-multi-input.test.ts` (byte comparisons with the pinned macOS arm64 reference at test time).
