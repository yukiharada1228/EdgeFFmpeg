# Rawvideo partial final frames

The rawvideo container has explicit bounded partial-frame policies. The default
remains strict. `partialFrames: 'packet'` assembles the final short packet,
retains its actual size and marks it key/corrupt (`flags: 3`). `'discard'`
exposes only complete frames. Unknown policies are rejected. Each packet owns
its bytes and every read and allocation remains bounded by the supplied limits.

The raw CLI uses the packet policy for streamcopy. Raw and framecrc muxers
accept a short corrupt packet only with explicit permission; the fixed muxer
also requires it to be the final planned packet. Timed raw muxing retains its
actual byte count and framecrc's `F=0x3` suffix, including output clock changes.

Decoding/re-encoding recovers complete frames and publishes the output before
reporting a corrupt-input exit (183 with `-xerror`) or excessive decode-error
rate (69). The finite EOF policy counts one bad tail against the complete
frames and the bad packet. `-max_error_rate` uses the shared Native float32
parser, including NaN/infinity, last-value selection and negative thresholds.
Raw-to-PBM now consistently uses the shared raw pipeline for these options.
Before publishing partial-input results, the accepted source generation is
revalidated. Storage failure, cancellation or source replacement aborts staging;
a deliberate post-publication error retains its published output in the result.

Node/R2/launcher comparisons cover gray, RGB24, YUV420P and MONOW, zero/one/two
complete frames, two tail lengths, raw/copy/BMP/PBM output, framecrc/image2pipe,
default/xerror and error-rate thresholds. Clean-input negative/NaN/infinite
thresholds and copy seek/frame limits/output clock changes supplement the matrix.
Unit controls preserve strict/default validation, ownership and mux permission.
The existing 2520-case streamcopy corpus now compares recorded `nativeStatus`
instead of its old success/failure projection, including 120 exact 234 errors.

Early-terminated decoding and error reporting remain incomplete. The pinned
reference has scheduler-dependent read-ahead: with 13 gray input bytes, copy,
`-frames:v 0` and `-xerror`, 20 identical runs produced both 0 and 183.
The committed `tests/fixtures/raw-partial/early-stop-observation.json` records
this observation; it is not an allowed-result set or a parity certificate.
The current EOF error policy does not certify that asynchronous early-stop
behavior. [PNG/QOI raw image encoding is also connected](raw-image-partial-frames.md).
General malformed input/read errors, complex/checkpoint recovery, broader
metadata and production/cross-platform certification remain incomplete.
