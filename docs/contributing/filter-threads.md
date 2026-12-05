# Filter thread profiles

The reviewed scaler slice profile now reaches linear plans, batch graphs,
replay execution, frame actors and dynamic scale nodes. `filterThreads` is a
positive integer captured when the plan/engine is created. The default is 16;
it models numeric slice boundaries and does not allocate host threads.
Explicit raw CLI `-filter_threads` also works through `-vf` chains, including
automatic converters, explicit scale, format constraints and frame operators.
Zero in the CLI retains the reviewed 16-thread profile, not host CPU detection.

Slice boundaries matter for the pinned unscaled RGB444 C path: the ordered
dither uses a slice-local row origin. Different counts can therefore change
bytes even when dimensions and the conversion matrix are unchanged. Controlled
Native comparisons set the same explicit count on both sides. This does not
certify automatic Native thread selection on an arbitrary machine.

Linear plans expose their captured count and reject a different per-frame
`filterThreads` before reading frame storage. Nondefault counts enter the
checkpoint binding and prevent restoration under a different profile. The
omitted/default profile and explicit 16 retain identical legacy v2 bindings.
Batch/replay/actor/dynamic execution also captures options; later mutations of
the caller's configuration do not change conversion stages.

The batch and actor format gates now admit the twelve established packed
RGB/BGR444/555/565 layouts in both byte orders. Numerical conversion and
operator-specific validation still apply. Other previously unsupported storage
formats do not receive a fallback substitution. Tests include two-branch
packed hstack copying through batch, replay and frame actors.

Native evidence covers four geometries (8x6, 16x16, 16x18, 16x32), YUV420P,
YUVA420P and YUV422P input, four RGB/BGR444 destinations, profiles 1/2/4/16,
scalar/default arithmetic, four filter chains, BMP/raw encoders and both
framecrc/image2pipe sinks. Additional API cases cover all twelve packed
layouts, independent timestamp retention and configuration ownership. Node,
actual workerd/R2 and the real launcher compare status and full bytes. R2
write/cancel/commit/source-change/replacement controls verify rollback.

Explicit thread options now reach the [image backends](image-filter-threads.md).
The [checkpoint command adapter](checkpoint-filter-threads.md) also preserves profiles.
The [complex command adapters](complex-filter-threads.md) use their independent integer setting. General automatic profiles, interpolation/color
contexts, arbitrary graphs, parallel/distributed execution, full errors and
production/cross-platform certification remain incomplete.
