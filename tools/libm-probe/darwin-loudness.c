// Records log10(), __exp10() (clang's pow(10.0, x) on Darwin), exp2() and tan() of the host libm: one big-endian binary64 hex argument per
// input line, four hex results per output line in that order. tests/fixtures/darwin-libm/loudness.json was recorded with it on the
// pinned darwin-arm64 reference host, and packages/avfilter/src/audio/darwin-libm.ts (darwinLog10, darwinExp10, darwinExp2, darwinTan)
// was compared with it argument by argument (tan only below its large-argument threshold).
// clang -O2 tools/libm-probe/darwin-loudness.c -o darwin-loudness && printf '3ff0000000000000\n' | ./darwin-loudness
// See docs/contributing/ebur128-loudnorm.md and tests/fixtures/darwin-libm/README.md.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern double __exp10(double);
static uint64_t bits(double x) { uint64_t u; memcpy(&u, &x, 8); return u; }
int main(void) {
  char line[64];
  while (fgets(line, sizeof line, stdin)) {
    uint64_t u = strtoull(line, 0, 16);
    double x;
    memcpy(&x, &u, 8);
    volatile double vx = x;
    double a = log10(vx), b = __exp10(vx), c = exp2(vx), d = fabs(vx) < 524288.0 ? tan(vx) : 0.0;
    printf("%016llx %016llx %016llx %016llx\n", (unsigned long long)bits(a), (unsigned long long)bits(b), (unsigned long long)bits(c), (unsigned long long)bits(d));
  }
  return 0;
}
