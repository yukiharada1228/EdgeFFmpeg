# PBM forced decoder frame rates

The decoded PBM image2pipe and pbm_pipe paths accept input `-r` with supported
single-video stream specifiers. Format-level rate selection and decoder-level
rate selection remain separate. As in the pinned frontend, the last typed rate
sets the demux option after generic `-framerate`, while the last matching video
rate forces decoded timestamps. Overwritten string values are not parsed.

Forced decoder timestamps start at zero and advance only for successfully decoded
frames. They use the inverse forced rate, independently of demux packet timing
and input seeking. Input duration, accurate seek trimming, output time selection,
synchronization and explicit encoder clocks compose with those decoded times.
Before any decoded frame is available, the existing demux-clock fallback remains.

The all-invalid, zero-dimension path now drains decoding before selecting its
failure status. Decoder failure under xerror and the configured error-rate limit
retain precedence over invalid filter dimensions. This corrects an existing
status difference also observable without an input rate override.

Streamcopy input-rate handling is not connected. General image2 scheduling,
arbitrary stream selection, malformed-input parity and diagnostic-text parity
remain incomplete. Existing parser/read-ahead limits, source-generation fencing,
transactional publication and filter-state budgets continue to apply.

Validation covers 1,710 complete Native file/status comparisons on Node and
846 on actual local workerd/R2, including six publication fault controls.
Twenty-seven scoped tests, seventy-six prior regressions and 3,109 unit tests
(11 platform cases not applicable) pass,
along with type checking and lint. This is scoped local evidence; production
Cloudflare and full compatibility remain unverified. The whole-project report
started before this change tests a separate frozen snapshot.
