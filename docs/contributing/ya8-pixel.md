# YA8 conversion and resizing

The direct swscale frame APIs now accept packed eight-bit luma/alpha (`ya8`):
`convertVideoFrame`, `resizeVideoFrame` and their existing bounded context paths.
The two components retain their interleaved byte offsets. Grayscale conversion
applies to luma while alpha retains its independent interpolation and range.
RGB/palette alpha rounding follows the pinned Native expansion path, and
monochrome input uses the full-range gray output path.

Thirty-two advertised conversion pairs cover YA8 to/from existing RGB, planar
RGB, gray and YUV layouts, plus palette and monochrome input. Odd 5x3 and even
8x6 sources use unchanged, 7x9 and 2x3 output geometry when the resize API
supports that pair; palette input has conversion-only coverage. Each Node and
actual workerd runtime compares 376 complete raw outputs against the pinned
canonical Native reference: 188 scalar and 188 selected-host arithmetic cases.
Patterns include alpha values around the rounding threshold and channel limits.
These tests verify direct frame APIs, with no R2 publication claim.

This does not certify arbitrary color metadata, every architecture, all pixel
formats or production resource behavior. The in-progress PNG filter connection
still has missing 16-bit conversion and palette resize paths; this foundation
is not a completion claim for that broader work. High-depth PNG layouts remain
available through their previously verified codec paths.
