# 16-bit luminance and alpha conversion

Direct frame conversion and default bicubic resize accept ya16be input and
produce ya16be, gray16be, gray, ya8, rgb24, bgr24, rgba, bgra, argb, abgr or gbrp.
Luminance and alpha retain their independent 16-bit values through filtering.
The existing 19/15-bit horizontal arithmetic is shared with gray16; packed
YA16 output uses the pinned single-tap, optimized two-tap and general writers.
Their luma/alpha rounding differs. The single-tap alpha writer's bit-8 clipping
guard is preserved, including negative overshoot that wraps when stored as a
16-bit word. Packed YA16 to gray uses ordered dither, independently of the
same-size planar gray16 copy rule.

Node and actual workerd each compare 968 complete raw outputs against the
pinned canonical Native reference: eleven targets, scalar/selected-host
arithmetic, eleven source geometries from 1x1 through 33x17, unchanged/7x9/2x3/
7x6 output sizes, and explicit 16-bit boundary/ramp values. All 44 comparisons
per group are mandatory. Horizontal-only resize and negative filter coefficients
exercise the distinct packed output paths. Three unit groups cover owned
padded rows, large exact timestamps, display aspect and storage/state/overflow/
cancellation preflights.

These are scoped frame API comparisons on the current host, not Linux Native
certification, measured production resource certification, or completed PNG
filter support. RGB48 and RGBA64 frame support is recorded in wide-rgb-pixel.md; broader PNG
integration is verified independently.
