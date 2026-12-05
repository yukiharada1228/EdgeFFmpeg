# PBM output sizing and encoder format selection

The finite PBM command path accepts output `-s` and matching single-video stream
selectors. It applies the last matching size after the explicit linear filter
chain, using the shared Native-style size parser. Invalid matching sizes fail
with 234 before file access for declared inputs. Unmatched audio, other-stream
and absent metadata selectors do not evaluate their values. Stream copy ignores
the size string, including malformed values.

A requested size creates a bounded filter plan even without `-vf`. Natural
output format negotiation uses that plan, then the final output pixel format and
geometry bind the execution plan. When source dimensions change, the plan is
reconfigured with the fixed requested output dimensions and its previous state
is disposed. Output time selection and synchronization retain the existing
filter-before-trim ordering. Framecrc dimensions and explicit output aspect use
the resized geometry. Raw input to PBM uses the corresponding rawvideo route,
including its size validation; the legacy raw error-policy route also receives
the size constraint.

Native PBM encoding supports monow only. A regular valid `-pix_fmt` request
therefore selects monow even when the requested name has no pixel storage here.
The same selection is used for decoded PBM and raw input. Unknown pixel names
fail with 234. The avutil metadata API `resolveVideoPixelFormatName` recognizes
the pinned build's 267 descriptor names, its aliases and little-endian shorthand;
`videoPixelFormatNames` exposes the frozen name list. This recognition does not
add frame storage, hardware devices or conversion support for those formats.
Plus-prefixed conversion control now follows the scoped PBM/rawvideo rules in
[pixel format conversion control](pixel-format-control.md).

Node and actual workerd/R2 compare full Native status and bytes across binary,
ASCII and changing-dimension input, raw/PBM/copy output, framecrc and packet wire
output, stream selectors and replacements, filtering, time/rate/aspect composition
and raw input. All descriptor names and selected aliases exercise PBM's singleton
encoder fallback without allocating the requested format. Native's own pixel
format listing independently checks the name set. Separate real Node launcher
checks and R2 third-write failure/cancellation controls cover publication.
Unit controls cover pre-I/O validation, ignored copy options, payload budgets,
name lookup and inherited-object-property rejection.

These are scoped implementations. Strict control on other codec/non-linear paths, other PNM
formats, general metadata and error policy, complex graphs and production
resource certification remain unfinished. Linux acceptance requires a terminal
receipt for the exact source, manifest and pinned references.
