# Synchronized rawvideo through the ordinary API

`FFmpeg.exec` with `createMediaBackend` now accepts `-r`, `-fpsmax`,
`-fps_mode` and `-enc_time_base` for the existing single-input rawvideo decoder /
rawvideo encoder path. Outputs are rawvideo or framecrc. It shares output option
resolution, Native synchronization decisions and output clock selection with the
timed and checkpoint components; an inferred encoder cadence also selects this
path when it differs from the declared decoder cadence. Streamcopy retains its
separate rate policy.

```typescript
const ffmpeg = new FFmpeg({filesystem, backend: createMediaBackend()});
await ffmpeg.exec([
  '-f', 'rawvideo', '-s', '9x9', '-pix_fmt', 'gray', '-framerate', '25',
  '-i', '/input/source', '-vf', 'scale=7:11', '-pix_fmt', 'rgb8',
  '-c:v', 'rawvideo', '-r', '50', '-frames:v', '3',
  '-f', 'rawvideo', '/output/result',
]);
```

Filtering and pixel conversion occur at source cadence. Output seeking preserves
filter preroll before synchronization; the source timestamp and encoder timestamp
remain separate until timing decisions. Frame limits apply to emitted copies,
and duration uses an encoder deadline as well as the source filter window. Empty
output retains the Native fallback header clock when no source frame initializes
encoding. Fractional and high source rates, input seeking and copyts use the same
range helpers as the checkpoint planner.

The adapter retains the last owned encoded packet and at most two compressed
runs. It drains each run one packet at a time under mux backpressure and checks
cancellation between copies. There is no array entry per duplicate and no
checkpoint journal's 256-revision limit on ordinary streaming. Existing frame,
conversion and filter working-set checks remain in force; those checks are not
measurements of complete isolate heap. Filter plans and timing state are released
on completion, early limits and failure.

After the final yielded packet, the accepted source handle is revalidated before
the mux commits output. On R2 this rejects a changed generation even if all source
reads already finished and only an output copy remains. The VFS provides the
actual generation guarantee; a custom mutable reader must implement its own
identity checks. A mux failure or cancellation aborts the staged destination.

Scoped evidence under `.build/video-sync-cli` covers 38 new assertions:

- Twenty source layouts, fifteen synchronization policies, scalar/selected-host
  arithmetic and rawvideo/framecrc output; fractional/high source clocks,
  inferred cadence, a 500-frame input and a 2,000-copy output. The Node matrix
  compares 1,754 complete files against the pinned Native reference.
- Seven source layouts on actual workerd/R2 compare 420 Native files, bounded
  writes, one committed output and no temporary residue. Six fault cases cover
  cancellation, writer failure and input changes/replacement both before packet
  reads and during the final limited output copy.

The combined run also includes 26 existing rawvideo, time/history and rate-parser
regression assertions. This is scoped ordinary rawvideo integration. Other
codec-specific backends, general temporal/nonlinear graphs, durable orchestration
and production resource/conformance measurements retain their existing limits.
See [video-sync-pipeline.md](video-sync-pipeline.md) for the separate resumable
pipeline and its pending-state format.

The same timing adapter also supports rawvideo-to-PBM encoding through the PBM
backend dispatcher. See [pbm-sync-cli.md](pbm-sync-cli.md) for encoded packet
headers, output formats and the separate decoder/error-policy scope.
