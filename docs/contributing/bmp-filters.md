# BMP command filters

BMP decoding now connects the shared bounded linear video filter planner to
`-vf`/matching video filter options and final output `-s` scaling. It negotiates
output formats before BMP encoder selection or rawvideo output. Framecrc uses
the filtered dimensions. Decoded frames pass through the filter plan before
output trimming so persistent palette dither state sees the same frames as
Native; input duration limits still apply before filtering. Copy plus a filter
is rejected with the Native error status before media I/O.

Plans, intermediate buffers and conversion states are checked against the
payload budget before opening output. Filter plans are disposed after success,
failure and pre-publication errors. R2 publication remains transactional and
fences the accepted source after filtering.

The connection exposed missing storage support for rgb0/bgr0/0rgb/0bgr in the
shared linear planner. These layouts now keep their unused bytes through frame
operators, channel conversion and resizing. Native distinguishes unscaled byte
permutations, scaling an alpha-bearing source and scaling a padded source;
comparisons preserve those byte differences instead of retagging pixels as
BGRA. RGB-to-palette input and RGB/YUV resize plans include these formats, with
alpha row storage included in the preflight bound where required.

Live Native comparisons cover BGR24, BGRA, gray, PAL8 and BGR0 BMP input; null,
flip, transpose, negate, gray/palette/YUV format conversion, scaling, composed
chains and final output size. They include raw/BMP binary output and complete
framecrc, input/output trim, explicit padded destinations, 1x1/4x4/8x6/4x5/16x4 geometry,
scalar and selected-host arithmetic. Node, actual workerd/R2 and actual Node
launcher paths are exercised; malformed filters, unknown bare-filter options,
copy conflicts, memory limits and failed-publication controls are included.

This is the existing linear filter subset. BMP output clocks now have separate evidence in [BMP clocks](bmp-clocks.md).
General complex graphs and broad command error policies remain separate work.

Direct frame API checks additionally compare YUV420/422/444, YUVA420, NV12/NV21,
gray, YA8 and all four padded RGB sources against all four padded destinations.
They use nonzero padding/alpha values, conversion and two resize sizes, four
source geometries and scalar/selected-host arithmetic in Node and workerd.
This catches physical-byte preservation and alpha-rounding differences that
BMP decoder output with zero padding alone cannot exercise.

Finite BMP input may change decoded dimensions or pixel format midstream.
The command path rebuilds the linear plan at each change while retaining the
first negotiated output size and format. After input seeking, negotiation uses
the first frame that will be processed, while the pre-seek frame is still
probed for decoder errors. Explicit filters, output size and
strict pixel policy remain active. Superseded plans are disposed; replacement
plans must fit the same frame/state limits. Copy continues to preserve packet
bytes. Scoped comparisons cover all pairs of BGR24/BGRA/gray/PAL8/BGR0 input,
fixed/changing geometry, time selection, seek, empty output and Native bytes on
Node, workerd/R2 and the real launcher. General malformed-input/read-error policy
and arbitrary filter graphs remain unfinished.
