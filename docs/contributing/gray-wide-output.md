# Sixteen-bit gray and YA output

Frame conversion and default bicubic resize now accept gray, YA8, monow,
monob, gray16be, ya16be, RGB24/BGR24, RGBA/BGRA/ARGB/ABGR, GBRP and PAL8 into
gray16be and ya16be. The gray8 API alias is normalized before sample access.
Packed, planar and palette storage are validated before allocation or reads.

Byte input uses the pinned hScale8To19 precision; byte RGB and monochrome use
the corresponding 16-bit intermediate shift. RGB/palette luma and range
conversion precede the existing 16-bit output writers. Alpha follows its own
filter and packed YA16 rounding rules, with opaque alpha when absent. Same-size
gray-to-gray16 instead uses Native planar-copy byte replication (value * 257),
which differs from the scaled value * 256 path. Wide words retain their bits.

Node and actual workerd each compare 2,464 complete canonical Native outputs:
twenty-eight pairs, scalar/default arithmetic, eleven source geometries and
four destination sizes. Tests use byte ramps, sixteen-bit boundary words,
packed bit patterns, palettes and independent alpha. Twenty-nine units check
padded owned storage, output strides, exact large integer clocks, resource and
cancellation preflight, aspect ratio and the gray8 alias.

This is finite current-host frame API evidence. New Linux Native verification
and complete changing-format PNG integration remain pending. Conversions into
wide RGB destinations and general color metadata still need work; this does
not constitute production certification.
