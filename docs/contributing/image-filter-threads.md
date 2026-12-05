# Image backend filter thread profiles

PNG, QOI, BMP and PBM paths now accept the global `-filter_threads` option.
The captured profile reaches natural format selection, automatic converters,
explicit filters, output conversion and filter reconfiguration after a decoded
geometry/format change. Raw input image encoders use the same resolution rule.
The profile models Native arithmetic; it does not allocate host threads.

Pinned `fftools/ffmpeg_opt.c` stores only the final option string. That string
is evaluated when a simple filter graph is configured. Earlier invalid values
can therefore be overwritten, and streamcopy never evaluates the value. The
shared resolver follows that ordering, the graph AVOption's zero default,
expression constants, range checks and ties-to-even integer rounding. CLI
zero/auto still selects the reviewed 16-thread profile; arbitrary host CPU
selection is not certified. Raw video now shares this resolver as well.

Cases include image decode/re-encode/raw/copy output, raw PNG/QOI/PBM encoding,
null/flip/size and constrained color chains, two frame patterns, three source
geometries, scalar/default arithmetic and profiles 1/2/4/16. Option ordering
controls compare valid expressions, range/syntax errors, overwritten failures
and ignored copy values. Concatenated 16×16 and 16×18 frames also exercise
filter reconfiguration in all four image backends across the three runtimes. PNG decoded input uses the reviewed CLI reference;
raw-to-PNG uses the reviewed encoder reference because their codec/protocol
sets differ. Both auxiliary identities and the primary reference are checked
before and after comparison. Node, actual R2/workerd and launcher comparisons
retain complete status, packet bytes and publication checks.

The BGR24-to-YUV420 chain also exposed the pinned aarch64 `rgb24toyv12_neon`
precision rule. A 16-pixel prefix retains the four-pixel chroma sum through the
coefficient calculation; the C remainder first truncates the component average.
The implementation now models that distinction for complete row pairs without
an expanded intermediate image. Direct Node/workerd tests cover widths
8/16/18/32, even heights 6/16/18, padded positive input strides, both CPU modes
and YUV420P/YUVA420P output. The odd-height SIMD/padding boundary and general
color contexts remain outside this finite evidence.

These are scoped command/numeric claims. Complex-command/checkpoint adapters,
automatic profiles, malformed-image/error precedence, all color/interpolation
contexts, cross-platform terminal acceptance and production/distributed
certification remain incomplete.
