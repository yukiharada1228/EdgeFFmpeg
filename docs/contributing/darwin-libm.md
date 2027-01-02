# darwin-libm: the reference host's exp(), log(), sin(), log10(), __exp10(), exp2(), tan() and log2()

`packages/swresample/src/darwin-libm.ts` (moved from `packages/avfilter/src/audio/darwin-libm.ts`, which re-exports it, so that the Opus decoder in libavcodec shares `darwinSin` and `darwinExp2`; `@edge-ffmpeg/swresample` exports the functions with `fma` as `darwinFma`) exports `darwinExp`, `darwinLog`, `darwinSin` and `fma`. acompressor and agate need the first two because Native feeds `log()` and `exp()` results straight into double output. chorus and flanger need `darwinSin` for their `generate_wave_table.c` tables (see [chorus-flanger](chorus-flanger.md)). On the pinned darwin-arm64 reference these are libsystem_m's functions. They come from the host OS, not from the reference binary.

showspectrum's `darwinCos` and compand's `darwinSinCos`, `darwinAtan2` and `darwinHypot` (with their host constants, now in `packages/swresample/src/darwin-libm-data.ts`; see [compand](compand.md)) moved with the module; the avfilter module re-exports them, and all of them share the module's `fma`.

ebur128 and loudnorm (see [ebur128 and loudnorm](ebur128-loudnorm.md)) add `darwinLog10`, `darwinExp10`, `darwinExp2` and `darwinTan`: `log10` for every loudness value, `pow(10, x)` (which clang compiles to libsystem_m's `__exp10` on Darwin) for loudnorm's gains and the BS.1770 histogram, `exp2` for f_ebur128.c's `ff_exp10` histogram and `tan` for the filter coefficients. On 4.8 million arguments V8's `Math` functions differ from these in the last bit (as do correctly rounded results: 346, 3,206, 3,239 and 770,383 of 2 million MPFR-checked `log10`, `pow(10, x)`, `exp2` and `tan` results differ from the host), while the ports match every one.

showwaves and showwavespic (see [showwaves](showwaves.md)) use `darwinLog10` for `log10(1 + |sample|)` and add `darwinCbrtInteger` (`packages/avfilter/src/showwaves-cbrt.ts`) for `cbrt(|sample|)`. Their arguments are only the integers 0..32769, so `tools/libm-probe/darwin-showwaves.c` records both functions over the whole domain. `darwinLog10` matches all of them; V8's `Math.log10` differs on 767. The host's `cbrt` is not correctly rounded: it is one ulp above the correctly rounded root at 2,829 integers and one below at 51, and V8's `Math.cbrt` differs from it at 3,836. `darwinCbrtInteger` builds the correctly rounded roots with exact BigInt midpoint tests and applies the two recorded deviation lists; `tests/unit/showwaves.test.ts` checks it against `tests/fixtures/darwin-libm/showwaves.json`.

astats (see [astats](astats.md)) adds `darwinLog2` for its entropy, `-sum(p * log2(p)) / 13` over the 8192-bin magnitude histogram, and uses `darwinExp` for its decay constant and `darwinLog10` for every dB value. On 4,001,010 probe arguments (`tools/libm-probe/darwin-log2.c`) V8's `Math.log2` differs from the host on 30,601, while the port matches every one.

showspectrum and showspectrumpic (see [showspectrum](showspectrum.md)) add `darwinCos` for `window_func.h`'s tables and, in `packages/avfilter/src/showspectrum-libm.ts`, the host's binary32 functions: `expf`, `exp2f`, `log10f`, `log2f`, `powf`, `sinf`, `cosf`, `__sincosf_stret` (which clang calls for `sinf(a)` and `cosf(a)` of one argument, and which is a different algorithm from `sinf`/`cosf`), `atan2f` and `hypotf`. Each evaluates in binary64 and rounds once to binary32, and none is correctly rounded: `expf`, `exp2f`, `sinf`, `cosf` and `powf` differ from the correctly rounded result on 0.1% to 0.6% of their arguments, `log10f` and `log2f` on a few hundred. The ports follow the instructions read with `dyld_info -disassemble`: `expf`/`exp2f` are a 128-entry `2^(j/128)` table with a two-term tail (`powf` reuses it after a 128-interval `128*log2` table); `log10f`/`log2f` a 65-interval table and a four-term polynomial; `sinf`/`cosf` one or two fused π/2 steps (a table of `2^k/π` parts in half turns from 120 or 2^26 on) with four- and three-term polynomials; `__sincosf_stret` a quarter-turn reduction and a paired product; `atan2f` an octant split and one paired product; `hypotf` `sqrt(x*x + y*y)` in binary64. `darwinCos` runs `sin`'s reduction on `|x|` with the polynomials swapped by quadrant parity. The constants and tables were read from the loaded library (`packages/avfilter/src/showspectrum-libm-tables.ts`); `tools/libm-probe/darwin-showspectrum.c` records host values, and its `blocks` mode hashes a function over whole binary32 ranges, with which the ports were compared over their domains (see [showspectrum](showspectrum.md)). `tests/unit/showspectrum.test.ts` checks them against `tests/fixtures/darwin-libm/showspectrum.json`.

## Why not Math.exp/Math.log

The probe used 4.4 million arguments: random bit patterns, the dynamics range [-60, 2], near-1 values, subnormals and both overflow edges. On it:

- V8's `Math.exp` and `Math.log` (fdlibm) differ from libsystem_m in the last bit for about 5% of `exp` arguments and 2.4% of `log` arguments.
- libsystem_m is not correctly rounded either. On 100,000 samples, 84 `exp` results and 1 `log` result differ from the correctly rounded value (mpmath at 200 bits).

So neither a correctly rounded implementation nor `Math` reproduces Native. The port follows the reference operation by operation and matches every one of the 4.4 million arguments bit for bit. The only exception is a signalling-NaN payload, which JavaScript cannot carry.

## Algorithms

- `exp`: `t = x * 128/ln2`, `k = floor(t)` and `fraction = t - k`. A low correction `fmadd(x, lo, -fmsub(x, hi, t))` and the table term `D[k & 127]` give `r`. The polynomial is `r * P4 * fmadd(r, fraction + P0, P2) * fmadd(r, fraction + P1, P3)`: the additive factors use the uncorrected fraction. The result is `fmadd(p, T, T)` scaled by `2^(k >> 7)` through the exponent field. Results below 2^-1022 take a separate subnormal tail, `((s + fmadd(T', p, T' - (s - 1))) - 1) * 2^-1022` with `s = T' + 1`. Arguments outside (-745.25, 709.78271289338409) return 0 or `x * DBL_MAX`.
- `log`: for positive normal `x`, `k = (bits + 0xc018100000000000) >> 52`, so `k` counts from about 0.748. The table index is `(mantissa + 2^44) >> 45` (0–128), `r = fmadd(m, inv, -1)`, and the polynomial is `r² * fmadd(r, C1, C0) * fmadd(r, r + C3, C2) * fmadd(r, r + C5, C4)`. When `k ≠ 0` the result is `fmadd(k, ln2hi, hi) + (r + (fmadd(k, ln2lo, lo) + p))`. When `k = 0`, `r` is rebuilt from the exact product `inv*m` with a 26-bit head. Subnormals are pre-scaled through `(bits | 1.0) - 1.0`. Zero gives `-inf`, negative input gives NaN, and NaN and `+inf` are returned unchanged.

- `sin` (|x| below the large-argument threshold `0x412000013be57a40`, about 2^19 + 0.6): zero returns itself. For |x| ≤ π/4 the pair is `(hi, lo) = (0, x)`. Otherwise `n = rint(x * 2/π)` (`frintn`), and the reduction uses three unfused products with the split π/2 = P1 + P2 + P3: `h = x - n*P1`, `hi = h - n*P2`, `lo = ((h - hi) - n*P2) - n*P3`. Even `n` takes the sin polynomial: `r = hi + lo`, `z = r*r`, a Horner chain of five `fmadd`s over six coefficients, and `fmadd(r, z*S, lo) + hi`. Odd `n` takes the cos polynomial: `z = fmadd(hi, hi, 2*hi*lo)`, six `fmadd`s over seven coefficients, and `fmadd(z, C, 1)`. Bit 1 of `n` flips the sign. The Payne-Hanek path for larger arguments is not reproduced, and `darwinSin` throws there. `packages/avfilter/src/audio/darwin-sin-large.ts` (`darwinSinLarge`, and `hostSinAll` for every argument) reproduces that path for acrusher and acontrast; see [simple audio effects](simple-audio-effects.md).

- `__exp10`: `exp`'s kernel with `128*log2(10)` (`0x407a934f0979a372`) and its low part (`0xbd2406db502402ca`) in place of `128/ln2`, the same tables and polynomial; arguments outside (about -323.607, 308.2547) return 0 or `x * DBL_MAX`.
- `exp2`: `k = trunc(x*128)`, one less for a negative sign bit (`fcvtzs #7`), the exact fraction `x - k/128`, `r = fraction + D[k & 127]/128`, `exp`'s polynomial with its coefficients divided by powers of two, and `exp`'s tail; |x| ≥ 1024 (1088 below zero) saturates.
- `tan` (|x| below `sin`'s threshold): `r = x` for |x| < π/4, otherwise `sin`'s reduction folded to one value `r = hi + lo`. Both of `sin`'s polynomials run on `z = r*r`: `s = fmadd(r, z*S(z), r)`, `c = fmadd(z, C(z), 1)`. Even `n` returns `s/c`, odd `n` returns `c/(-s)`.
- `log2`: `log`'s argument split (the same `k`, index and `r = fmadd(m, inv, -1)`) with its own table of `(inv, L)` pairs, `log`'s polynomial with its first two coefficients divided by ln 2, and `1/ln 2` whole and in two parts. `k ≠ 0` gives `(k + head) + fmadd(r, 1/ln2, tail + p)` with `head` the table logarithm cut to 27 bits; `k = 0` rebuilds `r` from the exact product `inv*m` as `log10` does: `((fmadd(error + (shifted - top), hi, r*lo) + (top*hi - (sum - L))) + p) + sum` with `sum = L + top*hi`.
- `log10`: `log`'s argument split (the same `k`, index and `r = fmadd(m, inv, -1)`) with its own table of `(inv, L)` pairs, `log`'s polynomial with its first two coefficients divided by ln 10, and `log10(2)` and `1/ln 10` in two parts. `k ≠ 0` gives `((k*lo2 + r/ln10) + (tail + p)) + fmadd(k, hi2, head)` with `head` the table logarithm cut to 26 bits; `k = 0` rebuilds `r` from the exact product `inv*m` as `log` does.

## Provenance

The instruction sequences, the 11 polynomial coefficients and the split constants (`128/ln2`, `ln2`) were read from libsystem_m on the reference host (macOS 26.5, Darwin 25.5.0, arm64). The tables were not copied. Their entries are the values of defining formulas, regenerated with 400-bit arithmetic and checked bit for bit against the host's tables:

- `exp`: `T[j] = RD(2^(j/128))` and `D[j] = RN(128 * log2(2^(j/128) / T[j]))`, for j = 0–127.
- `log`: `inv[j] = RN(1 / (1 + j/128))` to 21 significant bits, `L[j] = -ln(inv[j])` (minus `ln 2` for j ≥ 64), `hi[j] = RN(L[j])` to 21 significant bits and `lo[j] = RN(L[j] - hi[j])`, for j = 0–128.

The `log10` table is different. Its 129 reciprocals lie within 2^16 ulp of `1/(1 + j/128)` and were chosen so that their logarithm lies within 2^-12 ulp of a double (Gal's accurate tables). The search rule behind them is not documented and could not be reproduced, so the table carries the reference's own values, read from the host's libsystem_m; every logarithm was checked with MPFR to be the correctly rounded `-log10(inv)` (less `log10 2` for j ≥ 64). The `log2` table is the same kind: its 129 reciprocals lie within 2^16 ulp of `1/(1 + j/128)` but are not their rounded values, so it too carries the reference's own pairs (`tools/libm-probe/darwin-log2.c` prints them from the words after the function); each `L[j]` is `-log2(inv[j])` (less 1 for j ≥ 64) within 1e-15. `__exp10` and `exp2` reuse the `exp` tables (`exp2`'s corrections are `D[j]/128`, checked bit for bit against the host), and `tan` reuses `sin`'s constants.

`sin` has no table. Its instruction sequence, the constants π/4, 2/π, the three π/2 parts, the threshold and the 6 + 7 polynomial coefficients were read from the same libsystem_m (`dyld_info -disassemble` and `-section_bytes __TEXT __text` on `/usr/lib/system/libsystem_m.dylib`).

## fma

Each `fmadd` of the reference is computed with one rounding. The fast path is Boldo and Melquiond's emulation: an exact Veltkamp/Dekker product, TwoSum, and a round-to-odd addition. It is exact for binary64 when nothing underflows or overflows. Operands outside [2^-900, 2^900], or factors at or above 2^995, take the exact BigInt `fusedMultiplyAdd` from swresample. Non-finite operands use `a*b + c`, which has the same IEEE result.

## Evidence

`tests/unit/darwin-libm.test.ts`:

- 2,385 `exp` and 1,105 `log` reference-host values in `tests/fixtures/darwin-libm/exp-log.json`, selected mostly where V8 disagrees; see the fixture README;
- the special paths;
- an exact BigInt check of `T[j]` and `inv[j]` against their definitions, with bounds for `D`, `hi` and `lo`;
- 50,000 random and cancelling `fma` cases plus edge operands, against the BigInt FMA.

The acompressor/agate differential suite compares the end-to-end output bytes.

`darwinSin` is checked in `tests/unit/chorus-flanger.test.ts` against 2,200 recorded host values in `tests/fixtures/darwin-libm/sin.json`. On 1,400 of them V8's `Math.sin` disagrees with the host, and on 1,280 the host result is not the correctly rounded one (the sets overlap). While it was written it also matched the host on about 24 million further arguments (see the fixture README). `tools/libm-probe/darwin-sin.c` records host values. The chorus/flanger differential suite compares the end-to-end output bytes.

`darwinLog10`, `darwinExp10`, `darwinExp2` and `darwinTan` are checked in `tests/unit/ebur128-loudnorm.test.ts` against about 1,550 recorded host values each in `tests/fixtures/darwin-libm/loudness.json`, selected mostly where V8 disagrees (see the fixture README), plus their special paths. While they were written they matched the host on all 4.8 million arguments of the probe (`tools/libm-probe/darwin-loudness.c`). The ebur128/loudnorm differential suite compares the end-to-end output bytes and log lines.

`darwinLog2` is checked in `tests/unit/astats.test.ts` against 1,778 recorded host values in `tests/fixtures/darwin-libm/log2.json` (1,000 of them where V8's `Math.log2` disagrees, and one argument per table entry on both paths), plus its special paths. While it was written it matched the host on all 4,001,010 arguments of the probe. The astats differential suite compares the entropy lines end to end.

## Scope

These functions match libsystem_m of the pinned darwin-arm64 reference host. A different macOS release could ship different libm code. In that case the fixture test still passes, but the darwin-arm64 differential tests would show the difference. They do not reproduce glibc, which Linux natives use.
