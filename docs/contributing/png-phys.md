# PNG physical resolution and sample aspect

The bounded PNG decoder reads pre-IDAT pHYs sample aspect as raw integer pairs,
ignoring the physical-unit byte as the pinned decoder does. Duplicate chunks
use the last value. Bounded short reads, signed overflow and unknown ratios
follow the characterized decoder behavior; a pHYs after IDAT is rejected.
Absent metadata remains absent in the packet API. Decoded metadata and encoder
input ratios are owned snapshots. The encoder inherits sample aspect unless an
explicit option overrides it; other frame metadata remains unsupported.

The command path preserves decoder context across packets. A nonzero initial
stream numerator overrides later decoded ratios, including invalid initial
zero denominators. Packet copy retains the raw stream tuple and original PNG
bytes. Processing validates image aspect at final encoder geometry, so a ratio
invalid at the source dimensions may become valid after scaling. Raw and PNG
output both accept display-aspect overrides. Density options retain their PNG
encoder precedence.

Encoder initialization uses the first selected filtered frame, including output
preroll with a zero-frame limit. When no frame is selected, the last configured
filter-link aspect supplies the empty-output header. Link aspect can differ
from actual frame aspect: a no-op scaler preserves an unreduced frame ratio,
while configured scaler links normalize positive ratios. Metadata-only changes
do not recreate the filter graph. Actual resizing and pixel conversion compose
aspect changes, and later format/geometry changes retain the initialized output.

Each Node and actual workerd/R2 runtime passes 2,895 groups comparing 56,565
complete Native commands. The main matrix covers seventeen physical-metadata
sequences, fifteen PNG wire formats, five option profiles, raw/copy/PNG codecs,
three muxers and zero/two/all frame limits. Composition adds actual image2pipe,
png_pipe and automatic routes with seek/copyts, output selection/rates, scale,
density and display aspect, including empty output and late source changes.
A verified regular-file Native reference supplies direct route comparisons.
The real trusted-module Node launcher adds 1,209 complete comparisons in 155
groups. R2 controls inject 120 fourth-write failures, cancellations or source
changes and six later invalid-chunk failures; every case requires no published
output or staging objects. Twenty-five units cover ownership, bounded parsing,
CRC/order checks, output-geometry validation and zero-output preroll.

This is current Darwin execution evidence. Fresh Linux execution of this scope
remains pending; reference availability alone is not execution evidence. Native
comparisons on other platforms are skipped and reported as not applicable.
APNG, arbitrary color/ICC/EXIF metadata, full malformed-stream error-policy
parity and production resource certification remain incomplete.
