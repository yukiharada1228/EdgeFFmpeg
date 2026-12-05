# PNG significant precision

The decoder exposes valid sBIT precision as `metadata.bitsPerRawSample`.
It takes the largest declared component value, including alpha. Palette images
use three sBIT components and allow precision up to eight independently of
index depth. Short chunks are ignored; extra bytes are ignored after the
expected components. A zero or out-of-range component maximum leaves a prior valid chunk intact.
Chunks after IDAT are ignored, including between IDAT pieces. CRC and framing
budgets still apply. A tRNS chunk supplies full-depth alpha and suppresses that
packet's significant-precision update.

The encoder inherits significant precision from frame metadata, with explicit
options taking precedence. An explicit library option of zero omits sBIT.
Invalid inherited values fail before memory leases. Only sample aspect and
significant precision are supported as inherited PNG encoder metadata.

The command path retains decoder context and initializes encoder precision
from the first selected filtered frame. It then stays fixed for that encoder.
Metadata-only filters preserve precision. Pixel conversion and transforming
graphs clear it, including an explicitly configured no-op scale. A positive
`-bits_per_raw_sample` overrides this; a CLI value of zero retains Native's
inheritance behavior. Encoded packet copy retains its original bytes.

## Native frame-worker state

Native PNG keeps the last valid raw sBIT in each frame worker, while the codec
context's effective precision propagates from the previous worker. This
distinction is observable after transparent packets and after workers are
reused. The TypeScript command path models those metadata slots while decoding
packets serially. It does not spawn Native or parallel decoder processes.

The portable backend's default metadata profile is sixteen slots. Applications
can set `PngBackendConfiguration.defaultDecoderThreads`. Input
`-threads`, `-threads:v`, and matching single-stream selectors override it;
zero/`auto` select the configured automatic profile. Counts from one through
512 are supported; larger logical profiles are an explicit implementation
limit. Repeated/qualified options follow the scoped Native AVOption dictionary
and stream matching rules. General AVOption numeric expressions and output
thread controls remain incomplete.

The Node launcher selects its automatic profile from host CPU availability,
using Native's single-core rule and sixteen-worker automatic cap. The portable
backend's profile is explicit and independent of the Worker's hardware.
These slots preserve metadata semantics; they do not certify parallel decoding
throughput, process memory or Worker CPU limits.

## Verification

Node and actual workerd/R2 each pass 1,980 main groups comparing 30,240 complete
Native outputs across twelve metadata sequences, fifteen PNG wire types,
eleven filter/selection/override profiles, raw/PNG/copy codecs, two muxers and
zero/two/all frame limits. The reference uses an explicit sixteen-thread input
profile. Of these commands, 28,080 per runtime use the direct requested Native
filter path. The remaining 2,160 compare the `copy` filter to a Native `null`
equivalent: the pinned PNG oracle lacks `copy`. Pinned vf_copy.c declares it
metadata-only and copies frame properties; av_frame_copy_props in frame.c
retains private_ref/opaque_ref. This source-bound identity comparison is
separate from the additional [direct Darwin copy-filter evidence](png-filter-reference.md),
which now covers those 180 groups per runtime. Direct Linux execution remains
pending its separate profile review.

Another 31 groups per runtime compare 124 complete commands over 35 frames,
worker counts 1/2/3/8/16 and selected positions across worker reuse. The real
Node launcher adds 458 direct file comparisons: fifteen wire types,
three metadata sequences, selection/filter profiles, actual image2pipe,
png_pipe and automatic routes, explicit/automatic host worker profiles, and
eight AVOption dictionary cases. Forty-three units cover parsing, ownership,
transparent keys, encoder precedence, CRC/budgets and invalid worker profiles.
All 120 R2 third-write fault cases require no published output or staging
objects after cancellation, write failure or source generation change.

This is current Darwin execution evidence. Fresh Linux execution of this scope
remains pending. APNG, general color/ICC/EXIF/text metadata, direct Linux PNG-oracle
copy-filter execution, full thread/error-option parity, and production resource
certification remain incomplete.
