# Bounded video-rate parsing and rawvideo clocks

Positive decimal/fraction input rates use the existing Native bounded rational
conversion when exact reduction exceeds 1,001,000. Like `av_parse_video_rate`,
parsing retries with INT_MAX when the first result is zero or infinity. Named
rate aliases and exact fractions within the bound retain their existing path.
Signed32 colon ratios and bounded arithmetic expressions are supported as
described below.

The parser is compared with a small development-only C oracle linked against
the hash-verified pinned libavutil archive. The 197 inputs include representable,
approximated, saturated, tiny, zero and invalid rates. The same comparison runs
inside local workerd without Node compatibility. Native code is not part of
media execution.

Rawvideo's declared packet timestamp clock is distinct from the inferred
stream-info cadence used by encoding. The CLI now reuses the bounded standard
rate probe for unreliable raw clocks (below five or at least 101 fps), simulating
known tight packet timestamps rather than caching media. Reliable clocks retain
their declared rate. Forced decoder rates remain separate. When the inferred
encoder clock differs, encoded timestamps are rescaled and the timed muxer uses
that output clock. Copy retains the demux clock and the existing probe/seek
packet-duration transitions.

Node and public R2 compare 320 complete Native CLI outputs each: twenty rates,
one/four/eighteen/forty-eight input frames, rawvideo encode/copy, raw/framecrc
output and a two-frame output limit. The four input-count assertions retain the
default five-second test deadline independently. R2 checks publication and
staging cleanup. The inferred-rate probe reserves a fixed 12,768-byte Float64 state payload
against the resident budget before opening input/output. Unit coverage rejects
an insufficient budget without performing I/O; copy and forced-rate paths skip
this unnecessary probe. This is payload accounting, not measured Worker heap.

General clock inference, unrestricted expression resources, long-duration
rounding behavior and all container-specific rate constraints remain open.

A previous unit assertion expected `1001001/999983` to be rejected. It now asserts
Native's exact bounded result `939053/938098`; the input case was retained, and
all other existing invalid-input cases remain. The earlier failure is preserved
in local evidence rather than presented as a successful check.

## Colon ratios

Signed32 `num:den` input follows Native integer-ratio reduction rather than
floating-point expression evaluation. Both signs are retained until reduction,
so `-25:-1` is a positive rate. Native first reduces with a 1,001,000 bound and
retries with INT_MAX when numerator or denominator is zero; nonpositive final
rates are rejected. Leading whitespace and whitespace after the colon follow
`sscanf` conversion rules. Whitespace before the colon, trailing whitespace
(including a final newline) and extra characters do not take the ratio path.

A 166-input matrix matches the pinned C oracle in Node and local workerd,
including INT_MIN/INT_MAX, mixed signs, zero, whitespace and invalid syntax.
The oracle now receives each full test string as a separate argument, preserving
embedded whitespace. The preceding 197 approximation cases still pass. Each
Node/R2 CLI path also matches 96 complete rawvideo outputs (six colon rates,
four input counts, encode/copy and raw/framecrc) and 72 BMP outputs (six rates,
three codec paths, zero/two frames and bitexact on/off). R2 checks publication
and staging cleanup for every output.

Out-of-signed32 colon fields, unrestricted expression resources, all error diagnostics
and production resource evidence remain open. The existing 128-character parser
bound is retained. No capability is promoted to conformant or bitexact.

## Rate expressions

`parseVideoFrameRate(text, numericProfile)` now accepts the existing bounded
av_expr grammar, functions, constants, scientific/SI/hex literals, state variables
and sequencing. The default profile remains `darwin-arm64`; `linux-x64` is an
explicit reference choice. Media backends forward their configured profile for
input rates, forced decoder cadence, output `-r`/`-fpsmax`, BMP and graph planners.
This selection is not inferred from the machine running a Worker.

As in Native `av_parse_video_rate`, a zero/infinite first approximation triggers
a new parse/evaluation with fresh variable/random state before INT_MAX reduction.
A stateful retry fixture distinguishes fresh evaluation from reuse. Positive
plain decimals/fractions and named aliases retain their existing fast paths.
Fast-path matches must consume the whole string: a final newline after a decimal
otherwise incorrectly changes its power-of-ten denominator. The whitespace
fixtures cover this boundary explicitly.

A 109-input matrix matches pinned libavutil in Node and workerd: functions,
operators, scientific/SI/hex syntax, lazy branches, finite loops, deterministic
random state, retry state, whitespace and failures. Each Node/R2 path also
compares 288 complete rawvideo outputs and 216 BMP outputs, using eighteen
expressions and the existing codec/count/header matrices. BMP assertions are
partitioned by codec with the default five-second deadline retained. Prior
197 approximation and 166 colon parser cases still pass.

Separate unit and eight-command R2 controls verify explicit profile propagation.
Their Linux-labelled results are configuration-routing evidence, not a new
Linux Native comparison. Unit guards cover NUL, input length, invalid profiles
and nonterminating evaluation. The existing 128-character rate bound and the
evaluator's operation/execution bounds remain; unrestricted expressions, exact
Native diagnostics, wall-clock-dependent values, complete graph/container rate
inference and production memory/CPU certification remain open. The old `1+2`
and `1e3` rejection cases now assert exact Native results 3/1 and 1000/1, rather
than removing either input from coverage.
