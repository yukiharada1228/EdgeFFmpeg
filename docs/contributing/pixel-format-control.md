# Pixel format conversion control

The finite rawvideo, PBM, PNG, QOI and BMP command paths accept output `-pix_fmt +name` and
bare `-pix_fmt +`. The last matching pixel option selects both its format and
conversion policy. Packet copying ignores the pixel string, including malformed
names. Ordinary pixel requests retain automatic conversion.

The plus policy disables inserted format converters in the bounded linear
negotiator. It does not disable an explicitly declared `scale` or the scaler
created by output `-s`. An incompatible link therefore fails with Native status
234, while a declared scaler can bridge the formats it supports. `format=...`
constrains a link; it does not perform conversion by itself.

A specified name is normalized before encoder selection. PBM's singleton monow
fallback still applies to a specified valid name. A bare plus leaves the sink
format unspecified, retaining the negotiated format. A PBM encoder consequently
rejects a non-monow result even if the graph itself can preserve that format.
Changing PBM input dimensions reconfigure the plan with the same conversion
policy. The legacy raw PBM path and the normal rawvideo route share this policy.

The public linear `VideoFilterNegotiation.disableAutoConvert` option exposes the
same constraint. Its default is false. Checkpoint bindings distinguish true from
the default policy, even when the current stages match; explicit false retains
default-policy checkpoint compatibility. Compiler and plan ownership remain
bounded and disposable on success and failure.

Systematic rgb8/bgr8/rgb4_byte/bgr4_byte input now participates in default bicubic
resizing to the declared RGB, gray and YUV targets. This connects the bgr4_byte intermediate that
Native can choose for monochrome hflip. Shared palette lookup follows Native's
unclipped index-to-RGB table and eight-bit YUV rounding before filtering, including
high index bits. It avoids an intermediate expanded RGB image and does not pair
palette chroma samples as packed RGB samples. Palette alpha behavior is retained.

Complete Native comparisons cover decoded/dynamic PBM and declared RGB/mono raw
input, rawvideo/PBM/copy output, null/hflip/format/scale links, explicit sizes,
empty output, EOF selection, rate changes and the legacy raw path. Separate
systematic-palette cases exercise all 256 byte indices, odd/even sizes, up/down
scaling, six target formats, and scalar/default arithmetic. Node, actual
workerd/R2 and the real Node launcher compare full status and bytes. R2 write
failure/cancellation controls verify transactional publication. Unit checks cover
constraint rejection, explicit scaler admission, checkpoint policy binding,
pre-I/O checks and resize state bounds.

PNG, QOI and BMP use the same linear conversion policy, including encoder
format fallback for named requests and preservation for bare plus. Copy ignores
the pixel string. PNG reconfiguration retains the policy. Non-linear video
execution does not yet expose strict output control. Unsupported pixel storage/conversions, broader interpolation/scaler
options and full production/error conformance remain unfinished. Linux acceptance still
requires a terminal receipt for the exact source, manifest and reference pins.
