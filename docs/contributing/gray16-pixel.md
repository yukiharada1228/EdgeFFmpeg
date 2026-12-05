# 16-bit grayscale conversion and resizing

Direct frame APIs accept big-endian 16-bit grayscale input for default bicubic
resize into gray16be, gray, ya8, rgb24, bgr24, rgba, bgra, argb, abgr and gbrp.
They retain 16-bit source precision through filtering. Horizontal rows use the
pinned 19-bit/15-bit paths, and 16-bit vertical output preserves Native signed
32-bit accumulation, clipping and rounding. Conversion to gray uses Native's
separate same-size planar copy/dither rule or scaled ordered dither. Packed YA8
uses its own output rounding; RGB output does not truncate the source before
scaling. Other high-depth layouts and arbitrary color metadata remain unfinished.

Node and actual workerd each match 480 complete raw outputs against the pinned
canonical Native reference. Ten targets, scalar/selected-host arithmetic, eight
source geometries (1x1 through 33x17), unchanged/up/down output sizes and explicit
16-bit boundary/ramp values are included. Every target must advertise resize
support and execute all 24 cases per profile, so a support regression cannot
silently remove resize comparisons.

Three unit groups verify owned tight output from padded rows, exact large
integer timestamps, sample-aspect preservation and preflight storage/state/
cancellation failures. State bounds include typed horizontal/vertical coefficients
and the reusable row. Frame and retained source storage are checked before
allocation. These are scoped frame API checks, not production memory or CPU
certification, arbitrary color-profile support, or durable distributed evidence.

This resolves grayscale input in the ongoing PNG filter matrix. RGB48 and
RGBA64 now have scoped frame support described in wide-rgb-pixel.md; the full
PNG filter change is verified independently.

YA8 packed output uses the pinned `yuv2ya8_1/2/X_c` rounding rules rather than
the planar 16-to-8 ordered dither. The general component renderer now excludes
YA8 from ordered dithering, retaining the one-tap/general rounding offset and
the two-tap interpolation rule. This also fixes changing-format PNG input that
selects YA8 after a seek and later converts a GRAY16 frame. The existing full
GRAY16 conversion/resize comparison and PNG dynamic-composition case remain
enabled; no alternative Native pixel hashes are accepted.
