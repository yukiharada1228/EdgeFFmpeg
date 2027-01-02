// Records sin() of the host libm: one big-endian binary64 hex argument per input line, one hex result per output line.
// tests/fixtures/darwin-libm/sin.json was recorded with it on the pinned darwin-arm64 reference host, and
// packages/swresample/src/darwin-libm.ts (darwinSin) was compared with it argument by argument.
// tests/fixtures/darwin-libm/sin-large.json (|x| >= 2^19) was recorded with it too, for packages/avfilter/src/audio/darwin-sin-large.ts.
// clang -O2 tools/libm-probe/darwin-sin.c -o darwin-sin && printf '3ff0000000000000\n' | ./darwin-sin
// See docs/contributing/chorus-flanger.md and tests/fixtures/darwin-libm/README.md.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void) {
  char line[64];
  while (fgets(line, sizeof line, stdin)) {
    uint64_t u = strtoull(line, 0, 16);
    double x;
    memcpy(&x, &u, 8);
    volatile double vx = x;
    double s = sin(vx);
    uint64_t a;
    memcpy(&a, &s, 8);
    printf("%016llx\n", (unsigned long long)a);
  }
  return 0;
}
