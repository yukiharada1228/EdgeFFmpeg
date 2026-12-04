# Final image source generation check

PNG and BMP command pipelines revalidate the accepted input handle immediately
before committing their single or grouped output. A bounded one-byte read at
zero uses the handle’s existing generation checks. Cancellation is checked on
both sides of that read; missing or short read data rejects publication.
An empty input has no byte to revalidate and retains its existing read rules.

This prevents buffered output from being published when a generation change is
observed after the last media read, including zero-frame output and frame limits.
It does not make the source read and output commit an atomic transaction; a
change after the final check remains outside this guarantee.

The helper is original storage lifecycle code, with no adapted FFmpeg algorithm.
Tests cover PNG/BMP decoding, packet copy and encoding, plus raw-to-PNG encoding.
Seventy actual workerd/R2 fault cases exercise changed bytes, equal-byte object
replacement, final read failure, short reads and cancellation. Fourteen stable
Native comparisons retain output bytes, including zero-frame header output.
The eight PNG comparisons require the separately reviewed auxiliary reference
pins; six BMP comparisons use the canonical reference. Linux PNG provenance and
full production conformance remain separate work.
