# Rawvideo negative-seek probe accounting

A failed negative input seek leaves the raw demuxer after its stream-info probe.
The bounded range planner now accounts for the pinned Native probe's trusted-rate
heuristic, 41/21-packet sampling limits, 5 MB/5 s caps and the first two packets
excluded from codec duration accumulation. The calculation uses at most 41
logical packet steps and allocates no media buffer.

Ten complete regular-file Native comparisons pass for forced cadences 1/2, 1,
2, 7/3, 4, 4.9, 25, 101, 1000 and 2000 fps with 48 finite RGBA frames and framecrc
output. Existing rawvideo time and signed-time suites also pass all 18 tests.
This corrects shared raw input range selection; it does not establish arbitrary
seek/error-policy parity or production conformance. The source is pinned
`libavformat/demux.c` stream-info analysis. Raw evidence is in
`.build/qoi-seek/negative-raw-native.json` and `shared-raw-regression.json`.
