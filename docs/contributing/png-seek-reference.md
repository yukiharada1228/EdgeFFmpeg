# PNG file and indexed-transport reference

PNG input seeking needs a Native file transport and the actual png_pipe demuxer.
The three existing PNG auxiliary profiles only provide pipe protocols and
image2pipe. The separate `npm run reference:png:seek` recipe adds file protocol
and `image_png_pipe`, the configure name for the CLI's `png_pipe`. Canonical and
existing decoder/CLI/encoder reference flags and pins are unchanged.

The new profile is recorded in `compat/png-seek-reference-pins.json`. The build requires a clean upstream checkout. Verification
binds the pinned upstream commit, exact configuration, host, complete metadata,
ffmpeg/ffprobe/zlib-version hashes, SDK zlib hash, OS build and runtime zlib
version. It also executes the binary's demuxer/protocol listings to prove png_pipe,
image2pipe and file support. Metadata validation refuses changed source/flags,
missing or extra artifact declarations, and platform fallback. The build never
updates reviewed pins automatically; `--record-existing` still requires the
exact compiled configuration and clean upstream.

Only Darwin arm64 is currently reviewed for this new profile. It is a separate bootstrap step only on hosts with a reviewed seek pin.
The three-profile normal PNG comparison gate stays unchanged until a separately
reviewed Linux recipe and pin exist. The existing Linux profile checks remain mandatory. No
Linux seek behavior, new production resource guarantee or completed EdgeFFmpeg
input-seek implementation is claimed by this preparation step. Subsequent
runtime comparisons are recorded separately in [PNG seeking](png-seek.md).

Run `node tools/png-reference/seek.mjs` to verify, then
`node tools/differential-runner/png-seek/characterize.mjs` to record 189 Native
commands in `.build/png-seek-characterize.json`. This uses a regular file with
three sequential/Adam7 PNG frames, three input transports, seven seek positions,
three codecs and three timestamp modes. The report binds reference metadata and
input SHA256, and is explicitly characterization rather than conformance.

In this finite sample, png_pipe/automatic input can restart at the first indexed
position; later parser positions are unknown and seeking may warn and leave an
empty output. Nonindexed image2pipe instead retains its parser position after
failed seeking. Negative seeks and copyts combinations are retained in the
report. Runtime implementation must preserve the observed state transitions,
not replace seeking with a guessed frame skip.
