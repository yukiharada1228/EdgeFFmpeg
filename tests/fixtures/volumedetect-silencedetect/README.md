# volumedetect / silencedetect fixtures

`tests/unit/volumedetect-silencedetect.test.ts` uses these files. They record host-libm facts from the pinned
darwin-arm64 reference host (macOS 26.5, Darwin 25.5.0, arm64, Apple clang 21):

- `logdb.json`:
  - `histogramSha256` is the sha256 of the output of `tools/volumedetect-probe/logdb.c 0`. For each |x| in
    0..32768, that output gives the histdb bucket `(int)logdb(x*x)` and the max_volume text (`%.1f` of
    `-logdb(x*x)`). The unit test rebuilds the same text with `Math.log10` and `formatFixed`.
  - `sensitivePowers` is the whole output of `logdb 1`: the mean powers in 0..2^30 whose `%.1f` text changes within
    8 ulp of `-logdb(power)`. The only one is 2^30, where `log10(1)` is exact.
- `ts2timestr.json`: `[ts, num, den, text]` rows from `tools/volumedetect-probe/ts2timestr.c`. That program runs
  the pinned `av_ts_make_time_string2` body on the host libc over edge values, int64 extremes and random timestamps
  in twelve time bases. The rows include the round-half-even tie 48375/48000, which prints `1.007812`.

To regenerate:

```sh
cc -O2 -o .build/logdb tools/volumedetect-probe/logdb.c
.build/logdb 0 | shasum -a 256
.build/logdb 1            # about 4 minutes
cc -O2 -o .build/ts2timestr tools/volumedetect-probe/ts2timestr.c
```

Two more probes were used for measurements: `tools/volumedetect-probe/db.c` measured how far `Math.pow` is from the
host `exp2` that the dB suffix uses, and `log10.c` checked the precision's `floor(log10)` at powers of ten. See
`docs/contributing/volumedetect-silencedetect.md`.
