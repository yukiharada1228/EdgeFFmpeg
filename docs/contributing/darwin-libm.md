# darwin-libm: the reference host's exp() and log()

`packages/avfilter/src/audio/darwin-libm.ts` exports `darwinExp`, `darwinLog` and `fma`. acompressor and agate need them because Native feeds `log()` and `exp()` results straight into double output. On the pinned darwin-arm64 reference these are libsystem_m's functions. They come from the host OS, not from the reference binary.

## Why not Math.exp/Math.log

The probe used 4.4 million arguments: random bit patterns, the dynamics range [-60, 2], near-1 values, subnormals and both overflow edges. On it:

- V8's `Math.exp` and `Math.log` (fdlibm) differ from libsystem_m in the last bit for about 5% of `exp` arguments and 2.4% of `log` arguments.
- libsystem_m is not correctly rounded either. On 100,000 samples, 84 `exp` results and 1 `log` result differ from the correctly rounded value (mpmath at 200 bits).

So neither a correctly rounded implementation nor `Math` reproduces Native. The port follows the reference operation by operation and matches every one of the 4.4 million arguments bit for bit. The only exception is a signalling-NaN payload, which JavaScript cannot carry.

## Algorithms

- `exp`: `t = x * 128/ln2`, `k = floor(t)` and `fraction = t - k`. A low correction `fmadd(x, lo, -fmsub(x, hi, t))` and the table term `D[k & 127]` give `r`. The polynomial is `r * P4 * fmadd(r, fraction + P0, P2) * fmadd(r, fraction + P1, P3)`: the additive factors use the uncorrected fraction. The result is `fmadd(p, T, T)` scaled by `2^(k >> 7)` through the exponent field. Results below 2^-1022 take a separate subnormal tail, `((s + fmadd(T', p, T' - (s - 1))) - 1) * 2^-1022` with `s = T' + 1`. Arguments outside (-745.25, 709.78271289338409) return 0 or `x * DBL_MAX`.
- `log`: for positive normal `x`, `k = (bits + 0xc018100000000000) >> 52`, so `k` counts from about 0.748. The table index is `(mantissa + 2^44) >> 45` (0–128), `r = fmadd(m, inv, -1)`, and the polynomial is `r² * fmadd(r, C1, C0) * fmadd(r, r + C3, C2) * fmadd(r, r + C5, C4)`. When `k ≠ 0` the result is `fmadd(k, ln2hi, hi) + (r + (fmadd(k, ln2lo, lo) + p))`. When `k = 0`, `r` is rebuilt from the exact product `inv*m` with a 26-bit head. Subnormals are pre-scaled through `(bits | 1.0) - 1.0`. Zero gives `-inf`, negative input gives NaN, and NaN and `+inf` are returned unchanged.

## Provenance

The instruction sequences, the 11 polynomial coefficients and the split constants (`128/ln2`, `ln2`) were read from libsystem_m on the reference host (macOS 26.5, Darwin 25.5.0, arm64). The tables were not copied. Their entries are the values of defining formulas, regenerated with 400-bit arithmetic and checked bit for bit against the host's tables:

- `exp`: `T[j] = RD(2^(j/128))` and `D[j] = RN(128 * log2(2^(j/128) / T[j]))`, for j = 0–127.
- `log`: `inv[j] = RN(1 / (1 + j/128))` to 21 significant bits, `L[j] = -ln(inv[j])` (minus `ln 2` for j ≥ 64), `hi[j] = RN(L[j])` to 21 significant bits and `lo[j] = RN(L[j] - hi[j])`, for j = 0–128.

## fma

Each `fmadd` of the reference is computed with one rounding. The fast path is Boldo and Melquiond's emulation: an exact Veltkamp/Dekker product, TwoSum, and a round-to-odd addition. It is exact for binary64 when nothing underflows or overflows. Operands outside [2^-900, 2^900], or factors at or above 2^995, take the exact BigInt `fusedMultiplyAdd` from swresample. Non-finite operands use `a*b + c`, which has the same IEEE result.

## Evidence

`tests/unit/darwin-libm.test.ts`:

- 2,385 `exp` and 1,105 `log` reference-host values in `tests/fixtures/darwin-libm/exp-log.json`, selected mostly where V8 disagrees; see the fixture README;
- the special paths;
- an exact BigInt check of `T[j]` and `inv[j]` against their definitions, with bounds for `D`, `hi` and `lo`;
- 50,000 random and cancelling `fma` cases plus edge operands, against the BigInt FMA.

The acompressor/agate differential suite compares the end-to-end output bytes.

## Scope

These functions match libsystem_m of the pinned darwin-arm64 reference host. A different macOS release could ship different libm code. In that case the fixture test still passes, but the darwin-arm64 differential tests would show the difference. They do not reproduce glibc, which Linux natives use.
