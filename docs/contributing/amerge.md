# amerge audio filter

`amerge` merges N audio streams into one multi-channel stream. It runs only in complex audio graphs (`-filter_complex`/`-lavfi` and `compileAudioFilterComplex`); the runtime, negotiation, CLI scope, refusals and evidence are described in [complex audio filter graphs](audio-filter-graph.md). Provenance: `packages/avfilter/NOTICE-AMERGE` and `packages/avfilter/NOTICE-AUDIO-GRAPH`; source `packages/avfilter/src/audio-graph/amerge.ts`.

## Scope

Options `inputs`, `layout_mode=legacy` (disjoint layouts concatenate in native order, overlaps take the default layout). Packed u8/s16/s32/flt/dbl. Refused: `layout_mode=reset|normal`, inputs with different rates.

## Evidence

`tests/unit/audio-multi-input.test.ts` and `tests/differential/audio-multi-input.test.ts` (byte comparisons with the pinned macOS arm64 reference at test time).
