# atempo fixture

`rdft-float.json` holds the sha256 digests of the files that `tools/atempo-probe/rdft-float.c` writes on the pinned
darwin-arm64 reference host (macOS 26.5, Darwin 25.5.0, arm64; `.build/reference/libavutil/libavutil.a` sha256
`b8864b17...`). For each atempo window (64 to 16384) the probe writes:

- the Hann window;
- the forward and inverse RDFT factor and twiddle tables;
- `ff_tx_tab_<w>_float`;
- the sub-FFT input maps;
- 16 forward and 16 inverse RDFT outputs of xorshift32 inputs.

It does this with the default codelets (`fft_sr_float_neon`) and, as `c-*` files, after `av_force_cpu_flags(0)`
(`fft_float_c` over `fft<n>_ns_float_c`, which is what `-cpuflags 0` selects).

To regenerate:

```sh
R=.build/reference
clang -O2 -I$R -I$R/src tools/atempo-probe/rdft-float.c $R/libavutil/libavutil.a -o rdft-float
mkdir out && ./rdft-float out && (cd out && shasum -a 256 *)
```

`tests/unit/atempo-rdft.test.ts` rebuilds every file from `packages/avfilter/src/audio/atempo-rdft.ts` (and V8 `Math.cos` for the
tables) and compares digests. See `docs/contributing/atempo.md`.
