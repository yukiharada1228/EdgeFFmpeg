# Wide and YA8 input to packed monochrome

Frame conversion and default bicubic resize accept gray16be, ya16be, rgb48be,
rgba64be and ya8 into monow and monob. Gray words retain all sixteen bits;
wide RGB uses the pinned RGB16 luma matrix before the 15-bit horizontal stage.
Alpha is discarded. The existing monochrome threshold, ordered dither and
packed writer retain Native non-visible tail bits. The selected aarch64 path
also reproduces NEON virtual horizontal tail samples for wide input.

Node and actual workerd each compare 880 complete canonical Native outputs:
ten pairs, scalar and selected-reference default arithmetic, eleven input
geometries, four output sizes, boundary words and deterministic ramps. All
bytes are compared, including unused bits in the final packed byte. Ten units
cover padded input ownership, tight output, exact large integer clocks, state
preflight, invalid storage, cancellation and sample aspect ratio.

This is current-host frame API evidence. Linux verification is pending for
this addition. Changing-format PNG integration still needs conversions into
wide output formats; its complete acceptance matrix remains separate and
unfinished. General color metadata and production certification remain open.
