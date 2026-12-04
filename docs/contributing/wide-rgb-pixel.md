# RGB48 and RGBA64 frame conversion

Direct frame conversion and default bicubic resize accept rgb48be and rgba64be.
Targets are rgb48be, rgba64be, gray16be, ya16be, gray, ya8, rgb24, bgr24, rgba,
bgra, argb, abgr and gbrp (plus gray8 alias). Unchanged wide RGB geometry uses
Native's component copy/alpha expansion rather than a YUV round trip.

Scaled color paths preserve 16-bit source values through Native's RGB-to-YUV
matrix, paired chroma averaging before matrix quantization, and 19/15-bit
horizontal rows. Wide RGB output follows the pinned full-chroma single/two/
general packed writers, signed 32-bit vertical accumulation and separate alpha
rounding. Gray output applies the appropriate 15/19-bit range conversion and
ordered output dither. Each operation owns its output, retains exact integer
clocks and display aspect, and bounds frame/filter/row allocations before use.

Node and actual workerd each match 2,288 complete canonical Native raw outputs:
two source formats, thirteen targets, scalar/selected-host arithmetic, eleven
source geometries, four output sizes and explicit 16-bit boundary/ramp values.
All 44 cases per group must execute. The finite matrix includes odd/even widths,
unchanged geometry, horizontal-only resize, up/down scaling and negative taps.
Six unit groups cover padded ownership, large exact timestamps, display aspect
and storage/state/geometry/cancellation preflight for both source formats.

This is scoped frame API evidence, not general color-profile behavior, Linux
Native certification, measured production resource bounds, or full codec/filter
conformance. The broader PNG filter integration is tracked separately.
