# Image2pipe decoder selection

A single `image2pipe` input without an explicit decoder now selects among the
implemented PNG, QOI, PBM and BMP decoders from bounded signature/header reads.
It uses the same PNG/QOI/PBM probes as undeclared-input dispatch. BMP recognition
checks the `BM` signature and a 12..255-byte DIB header-size declaration using
six one-byte reads, following the pinned Native `bmp_probe` recognition rule.
Packet parsing and full validation remain the chosen decoder's responsibility.

The dispatcher snapshots the accepted input's size, bound read method and
optional probe method before the first asynchronous read. Detection and decoding
share that source and never reopen it. Explicit decoder choices take precedence.
Invalid paths, input/output aliases and unsupported multi-file requests retain
the existing preflight refusal path. Probe cancellation observes late provider
rejection and must not create a writer. This does not add JPEG or other image
codecs that are still unimplemented.

The differential suites compare complete output in Node and actual workerd/R2:
150 ICC sequence/input-seek/filter combinations, four additional ICC inputs,
four QOI inputs, four PBM headers and one BMP input. Every positive comparison
requires Native success; a valid PBM header containing a tab/comment after its
magic is accepted only with an explicit PBM decoder by the current Native
reference, and is an explicit automatic-detection refusal control. The PNG-only
auxiliary binary supplies PNG expectations; the independently verified primary
reference supplies BMP/QOI/PBM expectations. An auxiliary binary lacking a codec
cannot count as successful conformance simply because both sides fail.

Ownership, source mutation, explicit-decoder precedence, cancellation, invalid
paths, BMP header-size limits and short/overlong probe reads are unit controls.
The normal PNG/QOI Linux manifest includes all three suites; its source-bound receipt lists the exact file set.
Platform success still requires that terminal audited receipt.
