# PNG Workers comparison groups

The Linux auxiliary PNG discovery run `47353949324` failed 19 grouped tests
at the unchanged 5,000 ms test deadline. Each group ran up to 72 complete
Native/workerd commands, so a group timeout did not identify one slow command.
Six additional failures were tracked separately as reference arithmetic
mismatches; splitting these groups does not resolve numeric differences.

Three Workers test files now enumerate interlace, rate, size or target format
in the test table, leaving smaller inner loops. They retain the same 3,788
Native/workerd comparison pairs and 13 publication fault controls. The
71 original groups become 633 groups, not additional supported functionality.
Native subprocess and per-test deadlines remain 5,000 ms. Output byte, status,
read/write bounds, publication and bucket cleanup assertions are preserved.

The explicit contract migration records 58 old comparison groups and 620
replacement groups. Thirteen fault-control contracts remain unchanged. Eight existing image-source
PNG contracts gain an explicit explanation of their platform exclusions, as
required by the metadata checks; their identities and declarations are unchanged.
All other contracts outside the migrated groups remain unchanged. Comparison platform declarations still require
the reviewed Darwin auxiliary references; Linux pins are not added here.

An offline audit executes old and new test callbacks with stubbed oracle,
workerd and assertion providers. It compares sorted multisets of Native command
arguments, input bytes, subprocess deadlines and Workers request payloads. A
separate source check verifies unchanged assertion lines, apart from the
expected comparison count of each smaller group. This audit checks matrix
preservation, not codec correctness. Actual Native/workerd tests provide the
output evidence; raw reports remain under `.build/png-matrix-split`.

Actual macOS verification passed all 633 groups, all 21 focused metadata checks,
and the full 3,109 unit tests (11 platform cases not applicable). Type checking
and lint also passed.
Linux discovery results remain separate evidence.
