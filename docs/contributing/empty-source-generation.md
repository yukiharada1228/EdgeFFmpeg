# Empty source generation validation

Node and R2 ranged readers now validate the accepted source generation for
zero-length reads and reads at or beyond the accepted EOF. These operations
still return no payload and honor range limits. Invalid ranges and already
cancelled signals fail before metadata I/O; cancellation during verification
also rejects the operation.

R2 uses a metadata HEAD and compares version, ETag and size, including
same-content replacement. It does not issue a GET for these empty reads.
Node reopens the accepted canonical path, compares the existing file identity
and size/time tuple, and closes the descriptor without reading payload bytes.
Deletion, growth and same-content inode replacement are therefore detected.

Image and PBM/raw generation fences now issue a zero-length read for an empty
accepted source before publication. The raw direct path also fences an empty
source at commit. A synthetic zero extent created after an already reported
deferred raw read failure still validates metadata during its zero-length fence; only a repeated
known read-error class is tolerated without suppressing generation changes or
cancellation; directory read-error and cancellation policies are retained.

Actual Node/R2 controls cover raw/copy/BMP/PBM/PNG/QOI, single complex graphs
and synchronized replay, scaled output or ignored copy sizing, and both
software-header modes. Stable empty output headers match the pinned Native
reference (the reviewed PNG encoder auxiliary pin is required). Deletion,
growth and same-content replacement after a header write must abort all staged
output. The tested paths request only zero payload bytes, at most two fence
reads, and at most three R2 input HEADs including initial acceptance.
Direct reader controls cover empty/nonempty accepted objects, zero-length,
EOF and past-EOF ranges, and cancellation before/during metadata verification.
Workers bundles contain no Node/native/build fallback and only the trusted
zlib Wasm external. Existing Node filesystem, R2 runtime and deferred raw
input-error tests remain enabled.

A generation fence is a check before publication, not a transaction spanning
input and output objects. Mutation after that check, arbitrary remote storage,
other resource/concurrency/production contexts and cross-platform terminal
acceptance remain incomplete.
