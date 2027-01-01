// Records log10() and cbrt() of the host libm for every argument avf_showwaves.c can pass them: log10(1 + |sample|) and
// cbrt(|sample|) for int16 samples (0 .. 32769), plus cbrt(INT16_MAX), which the reference object computes at run time.
// One line per argument: decimal argument, then the big-endian binary64 hex of log10 and cbrt.
// tests/fixtures/darwin-libm/showwaves.json was derived from it on the pinned darwin-arm64 reference host:
// packages/avfilter/src/showwaves.ts (darwinLog10, Math.cbrt) was compared with it over the whole domain.
// clang -O2 tools/libm-probe/darwin-showwaves.c -o darwin-showwaves && ./darwin-showwaves
// See docs/contributing/showwaves.md and tests/fixtures/darwin-libm/README.md.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
static uint64_t bits(double x) { uint64_t u; memcpy(&u, &x, 8); return u; }
int main(void) {
  for (int k = 0; k <= 32769; k++) {
    volatile double vx = k;
    double a = log10(vx), b = cbrt(vx);
    printf("%d %016llx %016llx\n", k, (unsigned long long)bits(a), (unsigned long long)bits(b));
  }
  return 0;
}
