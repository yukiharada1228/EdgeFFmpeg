# Sixteen-bit RGB output

Frame conversion and default bicubic resize accept gray, YA8, monow/monob,
gray16be/ya16be, RGB24/BGR24, RGBA/BGRA/ARGB/ABGR, GBRP, PAL8 and existing
RGB48BE/RGBA64BE into rgb48be and rgba64be. The gray8 API alias is normalized
for storage access. All packed, planar and palette planes and their total
supplied storage are validated before output allocation or sample reads.

The source reader retains byte, monochrome intermediate or full 16-bit word
precision through the corresponding 19-bit horizontal stage. Byte and wide RGB
use their separate Native matrices and paired chroma rules. Gray uses neutral
chroma and full-range luma setup; monochrome retains its limited-range conversion.
Independent alpha keeps the source family's precision and writer rounding.
Same-size wide RGB retains its direct word-copy path. Byte RGB still follows
the Native matrix round trip, rather than replicating input RGB bytes.

Node and actual workerd each compare 2,816 complete canonical Native outputs:
thirty-two pairs, scalar/default arithmetic, eleven source geometries and four
output sizes. Cases include byte ramps, independent alpha, packed bits,
palettes, wide boundary words and both directions of resize. Thirty-three units
cover padded storage, ownership, exact large integer clocks, state/storage and
cancellation preflight, sample aspect ratio and the gray8 alias.

These are finite current-host frame API checks. Complete changing-format PNG
integration, new Linux Native verification, arbitrary color metadata, general
scaling options and production certification remain unfinished.
