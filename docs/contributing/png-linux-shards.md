# Sharded reviewed PNG/QOI integration

The normal Linux workflow keeps the complete committed `normal-files.json`
scope. Eight deterministic file partitions run with at most two jobs in
parallel, each in the existing locked Linux x86_64 container. Every job performs
the original canonical-artifact, bootstrap and reviewed profile verification.
No test file is removed, no profile is replaced and skipped tests still fail.
The job timeout bounds a failed shard; it does not turn a timeout into success.

`normal-shards.mjs` validates the full manifest and requires both canonical
`EDGEFFMPEG_PNG_SHARD_INDEX` and `EDGEFFMPEG_PNG_SHARD_COUNT` settings. Omission
of both retains the complete monolithic command. Sharded execution requires a
clean committed checkout matching `GITHUB_SHA`. The runner and Vitest config
use the same partition function and full-manifest digest.

Each schema-2 shard receipt has `scope: "shard"`, its index/count/manifest and
selected files, and `testFilesComplete: false`. The per-shard artifact name is
`linux-png-reviewed-integration-shard-N-attempt-A`. A successful partial receipt
cannot masquerade as the complete integration artifact.

The final `verify` job downloads the current run's shard artifacts and freshly
verifies/downloads the original canonical reference again. Aggregation requires:

- A successful matrix result and exactly one selected result per shard index.
- Identical run, committed source snapshot, container, pin and canonical identities.
- The exact manifest partition and actual test-source hashes for every part.
- Complete raw reports with no skipped/failed assertions, missing/duplicate files,
  empty files or inconsistent counters; receipt booleans alone are insufficient.
- Report and source snapshot digests checked from the downloaded bytes.
- Auxiliary executable and static-zlib hashes checked against committed pins,
  metadata identities with only the already-permitted host-kernel field omitted,
  and the current locked runtime-library hashes.
- An unchanged aggregate checkout/reference and the exact full union of files.

Artifacts are immutable across workflow attempts. A failed-job rerun can reuse
successful earlier parts from the **same run and same immutable inputs**. For
each index the reader chooses the newest available attempt, never falls back
past a failed newer result, and rejects future attempts or mixed source/run data.
Matrix success remains mandatory. Final artifacts use
`linux-png-reviewed-integration-attempt-A`; their receipt lists each contributing
artifact name, attempt and receipt/report digest.

Only the aggregate can write a complete passing receipt. It still sets
`compatibilityCertified: false`: this finite reviewed integration scope is not
full FFmpeg or production certification. Earlier schema-1 run artifacts and
currently running jobs are retained; they are not restarted because observation
or waiting time elapsed. A real successful Linux execution and artifact audit of
the current source remain necessary after changing the workflow.

Owned unit controls cover manifest partitioning, missing/duplicate/mixed parts,
false summary claims, source/pin/reference/binary/archive/report corruption,
actual uploaded directory layout, kernel metadata tolerance and attempt reuse.
These controls exercise the verifier; they do not substitute for Linux tests.
