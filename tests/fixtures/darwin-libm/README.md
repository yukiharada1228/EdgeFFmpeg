# darwin-libm fixture

`exp-log.json` holds `[input, result]` pairs, as big-endian IEEE binary64 hex, for `exp()` and `log()` of libsystem_m on the pinned darwin-arm64 reference host (macOS 26.5, Darwin 25.5.0, arm64). `tests/unit/darwin-libm.test.ts` checks `packages/swresample/src/darwin-libm.ts` against it.

The results were recorded by a C program built with `clang -O2` on that host. It reads one hex input per line, calls the libm functions through a `volatile` argument, and prints both results:

```c
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void){
  char line[64];
  while(fgets(line,sizeof line,stdin)){
    uint64_t u=strtoull(line,0,16); double x; memcpy(&x,&u,8);
    volatile double vx=x; double l=log(vx), e=exp(vx); uint64_t a,b; memcpy(&a,&l,8); memcpy(&b,&e,8);
    printf("%016llx %016llx\n",(unsigned long long)a,(unsigned long long)b);
  }
  return 0;
}
```

The input set had 4.4 million arguments: random bit patterns; the dynamics range [-60, 2]; values near 1; positive subnormals; the subnormal-result range (-746, -708); tiny arguments; and uniform arguments in [-746, 710]. The fixture keeps three kinds of input:

- inputs where V8's `Math.exp`/`Math.log` disagree with the host, sampled until a function has 1,000 entries;
- samples from the special paths;
- a random sample.

## sin.json

`sin.json` holds `[input, result]` pairs in the same format for `sin()` of the same libsystem_m. `tests/unit/chorus-flanger.test.ts` checks `darwinSin` against it. The recorder is the program above with `sin(vx)` as the only call and one result per line (`tools/libm-probe/darwin-sin.c`).

The input set had 3.98 million arguments: every `generate_wave_table.c` argument `((p/n) + (p/n)) * M_PI` for table sizes 12, 800, 26,666, 88,200, 96,000, 176,400 and 441,000, plus 2 million random arguments (uniform in (-7, 7) and (-2^19, 2^19), and random bit patterns from 2^-31 to 2^19). From each group the fixture keeps the arguments where V8's `Math.sin` disagrees with the host (600 table and 800 random), where the host's result is not the correctly rounded value (200 and 300), and a random sample (100 and 200): 2,200 entries.

Beyond the fixture, `darwinSin` matched the host bit for bit on about 24 million arguments while the port was written: every argument of 21 table sizes from 3 to 960,000, and 20 million random arguments in the classes above.

## loudness.json

`loudness.json` holds `[input, result]` pairs in the same format for `log10()`, `__exp10()` (what clang emits for `pow(10.0, x)` on Darwin), `exp2()` and `tan()` of the same libsystem_m, under the keys `log10`, `exp10`, `exp2` and `tan`. `tests/unit/ebur128-loudnorm.test.ts` checks `darwinLog10`, `darwinExp10`, `darwinExp2` and `darwinTan` against it. The recorder is `tools/libm-probe/darwin-loudness.c`, which prints the four results of each argument.

The input set had 4.8 million arguments: log-uniform energies in [2^-60, 2^12], uniform arguments over the whole `__exp10` range and over ±12 (dB/20), over the whole `exp2` range and the histogram range [-25, 5], uniform `tan` arguments in ±4, random bit patterns, values near 1, and `M_PI*f0/rate` of both BS.1770 filters for every rate from 1 to 800,000. From each function the fixture keeps up to 1,000 arguments where V8 (`Math.log10`, `Math.pow(10, x)`, `2**x`, `Math.tan`) disagrees with the host, a random sample, and the special arguments (zero, subnormals, infinities, the saturation bounds and their neighbours, the π/4 boundary of `tan`, the filter arguments of rates 1 to 39): about 1,550 entries per function. All four ports matched the host on every one of the 4.8 million arguments.

The log10 table in `packages/swresample/src/darwin-libm.ts` is the reference's own (129 reciprocal/logarithm pairs read from the host's libsystem_m): unlike the exp and log tables, its reciprocals are not the values of a formula.

## showwaves.json

`showwaves.json` holds `[input, result]` pairs for `cbrt()` and `log10()` of the same libsystem_m, under the keys `cbrt` and `log10`, with the integer argument in decimal and the result as big-endian binary64 hex. `tests/unit/showwaves.test.ts` checks `darwinCbrtInteger` and `darwinLog10` against it. The recorder is `tools/libm-probe/darwin-showwaves.c`, which prints both results for every integer from 0 to 32769 (the whole domain avf_showwaves.c passes: `|sample|` and `1 + |sample|`).

The fixture keeps every `cbrt` argument whose host result is not the correctly rounded cube root (2,880), every `log10` argument where V8's `Math.log10` disagrees with the host (767), the first few integers, the int16 extremes, and every 64th (`cbrt`) or 256th (`log10`) integer: 3,382 `cbrt` and 895 `log10` entries. Both ports matched the host on all 32,770 arguments.

## log2.json

`log2.json` holds `[input, result]` pairs in the same format for `log2()` of the same libsystem_m under the key `log2`, and under `table` the 129 `(inv, L)` pairs its `log2()` reads (big-endian binary64 hex, one pair per string). `tests/unit/astats.test.ts` checks `darwinLog2` against the pairs and the table against its defining bounds. The recorder is `tools/libm-probe/darwin-log2.c`: it prints one result per argument, and with the argument `table` it prints the 129 pairs from the words that follow the function in the library.

The input set had 4,001,010 arguments: uniform in (0, 1), astats entropy ratios `h/n` (the histogram entry over the sample count, n up to 2 million), values within 2^-10 of 1, random positive bit patterns, positive subnormals and the special values. V8's `Math.log2` disagreed with the host on 30,601 of them. The fixture keeps 1,000 of those disagreements (every second one of the first 2,000), the special arguments (zero, negatives, infinities, NaN, subnormals, `DBL_MAX`, 1/8192, 1e-8), random arguments, entropy ratios, arguments near 1, and one argument for each of the 129 table entries with `k ≠ 0` and with `k = 0`: 1,778 entries. `darwinLog2` matched the host on all 4,001,010 arguments.

The log2 table in `packages/swresample/src/darwin-libm.ts` is, like the log10 one, the reference's own.

## showspectrum.json

`showspectrum.json` holds what `avf_showspectrum.c` takes from the same libsystem_m, recorded by `tools/libm-probe/darwin-showspectrum.c`. Under `values`, one list per function of binary32 words (big-endian hex): `[argument, result]` for `expf`, `exp2f`, `log10f`, `log2f`, `pow02` (`powf(x, 0.2f)`), `sinf`, `cosf`, `sincosf_sin` and `sincosf_cos` (the two results of `__sincosf_stret`), `[y, x, result]` for `atan2f` and `hypotf`, and binary64 `[argument, result]` pairs for `cos`. For each unary float function the recorder walks a stride of its domain (every argument for `log10f` and `log2f`) and keeps up to 300 arguments where the host differs from the rounded binary64 function, then 200 random arguments; `atan2f` and `hypotf` get 300 pairs of moderate exponents and 300 random bit patterns; `cos` gets 400 arguments below 2^19. Under `windows`, `[win_func, N, fnv1a-32 of the binary32 table, overlap bits]` for the rect, hanning, hamming, blackman, bartlett and welch tables of `window_func.h` at N = 64 .. 131072, compiled from the pinned header with the reference build's `-O3 -fno-math-errno -fno-signed-zeros`. `tests/unit/showspectrum.test.ts` checks `packages/avfilter/src/showspectrum-libm.ts`, `darwinCos` and `generateShowSpectrumWindow` against it.

## sin-large.json

`sin-large.json` holds `[input, result]` pairs in the same format for `sin()` of the same libsystem_m at or above its large-argument threshold `0x412000013be57a40` (about 2^19), where `darwinSin` stops. `tests/unit/simple-audio-effects.test.ts` checks `darwinSinLarge` and `hostSinAll` (`packages/avfilter/src/audio/darwin-sin-large.ts`) against it. The recorder is `tools/libm-probe/darwin-sin.c`.

The fixture has 1,606 entries: 1,000 random arguments (600 with exponents 19–38 and 400 with exponents 19–1023, both signs, from a fixed linear congruential generator), the threshold and `DBL_MAX` with both signs, powers of two at every 64-bit word boundary of the 1/π window (exponents 64, 128, ..., 960) with their neighbours, 2^19, 2^20, 2^52, 2^53, 2^63 and 2^1023 with both signs, and 500 arguments near multiples of π/2 and odd multiples of π/4. V8's `Math.sin` differs from the host on 56 of them. While the port was written it also matched the host on 414,030 further arguments (400,000 random with exponents 19–1023, and 14,030 edge cases: every power of two from 2^19 to 2^1023 with both neighbours and both signs, and multiples of π/2 and π/4).
