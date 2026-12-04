# Wide input to indexed and low-color output

Frame conversion and default bicubic resize accept gray16be, ya16be, rgb48be
and rgba64be, plus packed YA8 byte input, into pal8, rgb8, bgr8, rgb4_byte and bgr4_byte. The path reads the
full big-endian samples, uses the pinned 16-bit RGB matrix and rounded paired
chroma when needed, and retains the 15-bit horizontal rows before low-color
quantization. It does not materialize a byte-rounded RGB intermediate. Gray
inputs retain their default full-range interpretation and neutral chroma.
Alpha is discarded for these opaque destinations. PAL8 includes the fixed BGR8
palette as well as the index plane.

The existing error-diffusion state owner now binds these source layouts and
preserves state across frames and checkpoints. Linear negotiation permits owned
storage formats and relies on each actual conversion stage to validate support;
legacy yuvj restrictions and other operators' format query sets are retained.

Node and actual workerd each compare 2,200 complete canonical Native output
files: twenty-five pairs, scalar/selected-host arithmetic, eleven source geometries,
four output sizes and explicit 16-bit boundaries/ramp values. Every requested
resize must execute. One hundred four-frame Native commands per runtime compare
300 fresh-context checkpoint continuation variants per runtime. Twenty Node
complete-plan Native commands additionally compare 60 restored plan variants
for wide-to-PAL8 up/down resize. Ten units cover padded ownership, exact large
integer clocks, fixed palette and frame/state/storage/cancellation preflight.

This is a finite current-host frame API scope, not new Linux Native or production
certification. Broader changing-format PNG integration still has missing
16-bit/8-bit/monochrome conversions and is not complete; its acceptance cases
are retained separately. Arbitrary color metadata and general scaling options
remain unfinished.
