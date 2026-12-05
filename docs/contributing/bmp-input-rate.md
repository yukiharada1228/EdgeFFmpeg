# BMP input frame rates

BMP input `-r` now resolves matching decoder stream overrides separately from
the demuxer's frame-rate dictionary. For a declared image2pipe/bmp_pipe format,
the last typed input rate updates that dictionary regardless of its stream
selector; only a matching video selector changes the decoder rate. Typed rates
also take precedence over generic `-framerate` options independently of order.

Automatic signature probing preserves its provenance after selecting bmp_pipe.
An input `-r` in that route changes only the matching decoder rate. It does not
retroactively add a format-level rate, and ignored decoder selectors do not
parse their rate values. Generic `-framerate` still applies to the probed format.

Decoded frames use the forced rate and a fresh sequential timestamp clock after
seeking; copy keeps packet timestamps in demux units. Filter and demux encoder
timebases remain distinct, and uninitialized encoder headers use the demux
fallback. Output rate/synchronization settings, time selection and source fences
compose with these input clocks.

Pinned Native regular-file comparisons cover known/automatic formats, option
orders, selectors and replacements, invalid rates, raw/BMP/copy output, complete
binary/framecrc data, input/output seeking, encoder demux/filter timebases,
copyts/start-at-zero and input durations. Actual workerd/R2 and Node launcher
checks supplement the Node API cases. Invalid applicable rates fail before
media I/O; R2 publication failures must leave no output or staging data.
