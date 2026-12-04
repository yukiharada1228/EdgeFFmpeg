# PNG linear filters and output sizes

PNG command execution now connects the shared bounded linear video filter plan
and final output-size scaling. This applies to declared image2pipe/png input,
png_pipe, automatic signature input and rawvideo-to-PNG encoding. Natural filter
output is negotiated before PNG encoder format selection. Filtered dimensions
and sample aspect feed the output headers. Explicit output size is applied after
the filter chain, and matching size selectors retain last-option precedence.

The plan checks frame, state and intermediate storage before opening the output
transaction. It is disposed on every exit. Filter state processes decoded frames
before time selection so skipped frames retain scaler history. Streamcopy rejects
filters before media I/O and ignores output-size requests. The owned high-depth
and palette layouts may pass unchanged negotiation links; conversion/resize stages
still validate their own implementation. Other operators retain their existing
format queries. PAL8 scaler state is included in complete-plan checkpoints.

The finite comparison matrix has 200 groups per Node/R2 runtime and 4,194
complete Native-equivalent commands per runtime: ten filter/size profiles, all
fifteen PNG wire color/depth pairs, mixed sequential/Adam7 frames, three codecs,
three muxers, zero/two/all-frame limits, automatic/png_pipe transport, time/rate
selection, and raw-to-PNG encoding. Tests retain every requested conversion and
resize rather than skipping unsupported cases. Sixteen R2 failure controls cover
write failure, cancellation and changed/replaced input generations with no output
or temporary publication. The real trusted-module Node launcher adds 120 complete
Native-equivalent output comparisons. Six preflight/copy units cover invalid
requests, oversized output and ignored streamcopy sizes. Four canonical Native
palette-plan commands cover twelve fresh-plan checkpoint continuation variants.

The PNG-enabled auxiliary reference has no png_pipe demuxer. Automatic/png_pipe
comparisons use the equivalent explicit Native image2pipe route; they do not
prove direct Native automatic-probe parity. The palette checkpoint comparisons
use the canonical reference. These are current-host finite checks, not fresh
Linux Native certification, general filter/metadata conformance or measured
production resource guarantees. Dynamically changing decode formats, arbitrary filters and full error-policy
parity remain unfinished; input seeking/copyts now have separate scoped evidence
in [PNG seek](png-seek.md).
