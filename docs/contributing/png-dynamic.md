# Changing PNG frame formats and dimensions

PNG decoding now rebuilds the bounded linear filter plan whenever the most
recent decoded frame changes pixel format, width or height. The first output
format and dimensions stay fixed, and an implicit final resize follows any
explicit user filter. Returning to an earlier source layout also creates a
fresh plan. Repeated frames in the same layout retain per-stage state, including
low-color error diffusion. An implicit null plan gives unfiltered conversion
the same state lifetime.

Each replacement plan is checked for frame, state and intermediate storage
before adoption. Invalid candidates are disposed; the active plan is disposed
on replacement and execution exit. Filters still run during source/output
selection preroll. The input duration origin is renewed with the input trim
filter on format reinitialization, matching Native filter state; it is checked
after decoding the incoming frame reveals whether reinitialization is needed.
Encoded packet copy keeps its original varying PNG packets.
PNG encoding keeps the first output geometry and encoder aspect setup.

The main comparison matrix has 1,350 groups per Node/workerd-R2 runtime:
all 225 ordered pairs of fifteen PNG wire types, six output/filter profiles,
raw/copy/PNG codecs, raw/framecrc/image2pipe muxers and zero/two/all frame
limits. Illegal copy-plus-filter requests are excluded. Each group uses five
frames: two first-layout frames, two changed-layout frames and a return to the
first layout; geometry changes from 3x5 to 7x9 and back, with sequential/Adam7
input. Each runtime compares 30,375 complete Native command outputs.

Another 135 groups per runtime compare 2,835 complete commands with composed
filters, output preroll/rate, input duration, seek/copyts and all three actual
input routes. The dedicated verified regular-file Native reference supports
png_pipe and automatic input directly. These routes do not use an image2pipe
equivalence shortcut. The real trusted-module Node launcher adds 540 complete
comparisons across fifteen changing pairs, six profiles and three routes.

R2 fault tests inject cancellation, write failure, content mutation or same-byte
generation replacement on the third output write, after reconfiguration.
Across fifteen pairs and raw/PNG encoders, all 120 cases require failure,
zero committed output and zero staging objects. Four units cover later filter
state overflow, decoded frame overflow, cancellation while reading the next
format and preservation of cleanup errors after rejection.

These finite checks use the current Darwin host. Reviewed Linux reference
availability is separate from executing this new matrix on Linux; fresh Linux
results remain pending. On other platforms these tests are skipped and reported
there as not applicable. Arbitrary color metadata, other dynamic filters,
complete malformed-input/error parity and production memory/CPU certification
remain incomplete.
