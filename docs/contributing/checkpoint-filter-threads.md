# Checkpoint filter thread profiles

The finite rawvideo checkpoint command adapter now accepts `-filter_threads`.
It uses the shared final-string resolver, including overwritten invalid strings,
and carries the selected profile into format negotiation and the JSON pipeline
configuration. The fixed producer and synchronized wrapper both use that
profile when planning filters. No host threads are allocated.

`filterThreads` is an optional positive integer up to 2147483647 in pipeline
configuration. Validation rejects malformed values before source acquisition.
The pipeline snapshots and freezes configuration. Nondefault profiles enter
both the pipeline checkpoint metadata and the nested graph binding, so a
checkpoint cannot be restored under another profile. Explicit 16 is normalized
to omission, preserving the legacy default configuration and snapshot bytes.

Native comparisons cover YUV420P/YUVA420P/YUV422P, four RGB/BGR444 destinations,
profiles 1/2/4/16, scalar/default arithmetic, 16×18 geometry, three distinct
frames, a format/flip chain and image2pipe/framecrc sinks. Both fixed and
passthrough synchronization pipelines are recreated and restored after every
unit on Node and actual workerd. R2/Workflows command tests additionally compare
profiles 1/16 with both CPU modes, timing paths and muxers. Existing runtime
replacement, pause/resume and publication tests remain enabled.

This connects the supported linear checkpoint command adapter. It does not
certify general automatic profiles, automatic complex graph thread profiles, arbitrary
color/interpolation contexts, production deployment or cross-platform parity.
