# asplit audio filter

`asplit` passes its audio input to N outputs. It runs only in complex audio graphs (`-filter_complex`/`-lavfi` and `compileAudioFilterComplex`); the runtime, negotiation, CLI scope, refusals and evidence are described in [complex audio filter graphs](audio-filter-graph.md). Provenance: `packages/avfilter/NOTICE-ASPLIT` and `packages/avfilter/NOTICE-AUDIO-GRAPH`; source `packages/avfilter/src/audio-graph/asplit.ts`.

## Scope

Option `outputs`; every output (and output file) receives every frame.

## Evidence

`tests/unit/audio-multi-input.test.ts` and `tests/differential/audio-multi-input.test.ts` (byte comparisons with the pinned macOS arm64 reference at test time).
