# Default packed monochrome output

The converter and bicubic resize API support monow/monob output from gray,
rgb24/bgr24, rgba/bgra/argb/abgr, gbrp, yuv420p/yuv422p/yuv444p,
yuva420p, nv12/nv21 and monow/monob. Raw CLI output and raw-input PBM encoding
share this implementation. Changing-size P1/P4 streams can now resize into the
first decoded frame geometry for packed output and PBM re-encoding.

The implementation follows the pinned libswscale default ordered dither, fixed
point arithmetic and one/two/general vertical writer selection. Non-visible
packed tail bits are compared too: Native writer branches have different tail
behavior, including initialized intermediate row padding and AArch64 horizontal
filter overrun replication. Same-format identity preserves packed bytes.

The legacy unscaled planar YUV-to-monob path models canonical tightly packed
input wire layout for paired-row tail reads. Provider row padding is excluded;
this does not promise equivalence with every native buffer allocation layout.
Output planes are owned; clocks remain exact. Existing source/storage, memory,
state-budget and cancellation validation runs before conversion.

Tests under tests/{differential,workers}/mono-output*.test.ts compare 640 API
outputs and 768 raw/PBM encoding commands per runtime. pbm-mono-dimensions adds
216 commands per runtime. Both scalar and selected host-default arithmetic are
covered. Four unit assertions cover endpoints/tails, ownership, canonical layout
and resource rejection. Six API and four CLI R2 fault controls check publication.
Scoped results and source/reference hashes are retained in .build/mono-output.

Custom dithering/error diffusion, general matrix/range profiles, additional
source layouts, explicit PBM filter commands and complete swscale/PNM conformance
remain open. These results do not certify the project or every CPU profile.
