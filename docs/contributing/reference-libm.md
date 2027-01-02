# Reference libm results for audio filters

Several ported audio filters call libm (`sin`/`cos`, `pow`, `hypot`, `pow(10, x)`) while computing constants from their options and the sample rate. JavaScript's `Math` functions are not the pinned Native's libm: on 10^6 random arguments V8 and the macOS arm64 libSystem libm disagree in the last bit for 2–40 % of `sin`, `cos`, `atan`, `log10` and `hypot` results and 0.2 % of `pow(10, x)` results, and neither is correctly rounded (checked against 200-bit mpmath). Reproducing Native byte for byte therefore needs the reference platform's results themselves.

`packages/avfilter/src/audio/reference-libm.ts` provides `referenceLibm(filter, fn, ...args)`: it returns the result recorded for these exact argument bits, or throws `AudioFilterError('<filter> requires libm <fn>(<hex args>), which is not tabulated from the reference platform')`. Filters call it while parsing (and, for rate-dependent constants, in their format constraint), so an untabulated option value or rate is refused before any output is opened. The entry points are the ones clang emits in the reference objects: `sincos` is `__sincos_stret` (sin and cos of one argument), `exp10` is `__exp10` (`pow(10.0, x)`).

## Supported domain

`referenceLibmDomain()` (`src/audio/reference-libm-domain.ts`) enumerates every option value with tabulated results:

| Filter | libm calls | Domain |
|---|---|---|
| stereotools | `__sincos_stret(phase / 180 * M_PI)` | `phase` at every whole degree 0–360 |
| deesser | `pow(i, 5)`, `__exp10(((m - 1) * 48) / 20)` | `i` and `m` on the 0.01 grid 0–1 (`f` needs none: `pow(f, 2)` compiles to `f * f`) |
| aemphasis | `__sincos_stret`, `hypot` (freq_gain), `pow` (FM-KF q) | every type and mode at 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000, 176400 and 192000 Hz |

1012 results in total. `tests/unit/audio-native-arithmetic.test.ts` checks that the domain needs exactly the tabulated keys (none missing, none unused).

## Regenerating

```sh
node tools/reference-libm/generate.mjs
```

The generator runs only on macOS arm64. It bundles the TypeScript domain with esbuild, runs it with missing results recorded instead of refused (`recordReferenceLibm`, which substitutes JavaScript approximations, so it iterates until arguments derived from earlier results converge), evaluates the missing calls with `tools/reference-libm/libm.c` compiled by the host `cc` (the libSystem libm the pinned Native links dynamically) and rewrites `reference-libm-table.ts`. The differential tests of the three filters confirm the table against Native output.

## Related arithmetic

`src/audio/native-arithmetic.ts` provides `fma`/`fms` (binary64 fused multiply-add with one rounding: the Boldo–Melquiond emulation — exact product, TwoSum, round-to-odd — inside the normal range, the exact BigInt `fusedMultiplyAdd` otherwise) and `fmaf` (binary32) for the multiply-adds clang contracts on arm64 (`-ffp-contract=on`). replaygain's per-window `log10` is not tabulated: it accepts JavaScript's result only when every value within four ulps gives the same histogram slot (see `docs/contributing/replaygain.md`).
