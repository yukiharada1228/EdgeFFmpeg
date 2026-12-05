# Packed RGB555/565 x86 output

The x86_64 pixel arithmetic profile now models the MMXEXT RGB555LE/RGB565LE
output selected by the pinned scaler. It retains Q3 luma/chroma through signed
multiply-high products, including separate green products, the two-tap chroma
approximation, signed-word wrap and unsigned saturated byte dithering. Its last
two output rows use the generic C path. Unscaled planar-YUV table converters,
other output byte orders, ARM and explicit scalar arithmetic keep their existing
selection rules. Production execution remains portable TypeScript.

The missing stage caused byte/checksum mismatches in the source-bound Linux
run [47546497978, shard 1](https://github.com/yukiharada1228/EdgeFFmpeg/actions/runs/47546497978),
job 145756177066: 96 BMP bitfield comparisons, 216 raw-BMP R2 comparisons and
four packed-endian launcher comparisons. This failed run is retained as evidence;
its source and all reference binaries were stable before/after execution.

The captured fixture records 48 exact Native framecrc strings from that run's
original assertion diagnostics, together with the input hashes, arguments,
source commit, reviewed Linux binary hashes and artifact/report digests. It does
not calculate expected values from the candidate. Node and actual workerd/R2
exercise these vectors using the explicit x86_64 profile on the current host. These are
semantic/checksum comparisons, not proof of complete image payload identity.
The fixture refuses changes to the named input, arguments or reviewed binary pin.

A temporary Darwin x86_64 build of the same pinned FFmpeg source reproduced the
316 failures for local diagnosis when Docker's metadata filesystem was read-only.
After the correction, all 316 full outputs match that diagnostic build, and all
48 available Linux Native checksum strings match it as well. The auxiliary build
is diagnostic only: it does not replace the canonical Linux binaries, change any
reviewed pin or establish Linux acceptance. The complete committed Linux normal
manifest and immutable eight-shard aggregation must run on the corrected source.
General color, interpolation, SIMD dispatch and production resource certification
remain unfinished.

The source adaptation is attributed under the existing LGPL notice. The checked-in
Linux fixture identifies artifact 15954597936 and SHA-256
`bbdb2317408f3cfeb8600f8171f9a63372dc4463df03daac56341f31e4720956`.
Its Native reference uses upstream commit
`946fcce07b6dcd0331c8cc609192aeff5e1924f8`, with the existing disabled-autodetect
and disabled-external-x86-assembly configuration; inline MMXEXT remains enabled.

The complete diagnostic x86 matrix has 6,090 matching statuses/full output files.
The current Darwin Native, R2 and real-launcher regression has 6,216 passing
cases with no failures or skips, including 96 frozen Linux checksum comparisons
(48 each on Node and R2). The canonical check passes all four type configurations,
declaration generation, lint, package boundaries and 3,824 unit tests, retaining
the existing 11 skips. No capability is certified by this correction.

To regenerate the captured strings, download the original immutable artifact and
run the following with its recorded Git commit available locally:

```sh
node tools/differential-runner/packed-rgb-x86/capture-linux.mjs path/to/artifact-15954597936.zip
```

The extractor verifies the GitHub archive digest, report digest, stable reference
identity and every historical input-generator dependency against the archived
source snapshot. It loads those dependencies from the recorded Git commit and
checks that current tests still produce the same input hashes and arguments.
The compact catalog adds 96 semantic contracts, for 182,903 total; all preceding
contracts remain unchanged.
