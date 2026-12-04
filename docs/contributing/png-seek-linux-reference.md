# Linux PNG seek reference candidate

The independent seek recipe builds the file/png_pipe reference in the locked
Linux x86_64 container, with the reviewed zlib source linked statically. Its
zlib stage is `.build/png-seek-native-zlib`; the existing three PNG profiles and
their recipe hashes/static libraries are unchanged.

The candidate workflow builds at two distinct workspace and FFmpeg source paths.
It requires byte-identical ffmpeg, ffprobe, zlib-version and static libz.a outputs.
Verification binds the upstream commit, recipe SHA, exact relative configure
flags, container, compiler, ELF64 x86_64 headers, loaded library hashes, static
zlib and runtime versions. Only the host kernel string is normalized. Actual
png_pipe/image2pipe/file capabilities are checked by executing the binary.

`tools/png-reference/seek-candidate.mjs` requires explicit GitHub Linux runner and
locked-container opt-in. It refuses replacement of a reviewed Linux seek pin.
After source/reference snapshots, it temporarily installs a proposal pin and runs
the six files in seek-files.json. All files/assertions must finish with zero
failures/skips; source, references and artifacts must remain stable. The original
pin is restored in finally and source cleanliness rechecked. The workflow also
checks the original hashes of all existing reviewed pin files. Proposals and
reports are artifacts for review; no workflow commits or certifies a pin.

Linux seek promotion is pending actual candidate evidence and artifact audit.
Darwin remains the only reviewed seek profile. The normal build entry point and
bootstrap can use the separate Linux recipe only after a reviewed Linux seek pin
exists. Generic metadata/plan units are not proof of Linux Native seek behavior.

A preceding normal PNG/QOI run (47402475382, source 4861af8) finished with 5,823
passed and two 5-second QOI group timeouts. Its source/artifacts/references were
audited as stable; the run remains failed. Both 126-command groups retain all
cases and per-command bounds, with their group limit now 30 seconds. A fresh
normal Linux run is needed to verify the correction and newer runtime changes.
