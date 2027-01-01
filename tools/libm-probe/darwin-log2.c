// Records log2() of the host libm: one big-endian binary64 hex argument per input line, one hex result per output line. With the
// argument "table" it prints instead the 129 (inv, L) pairs libsystem_m's log2() reads, one hex pair per line, taken from the words
// that follow the function in the library (the offset 0x1c8 is where its adr instruction points on the pinned macOS 26.5 arm64 host).
// tests/fixtures/darwin-libm/log2.json was recorded with it on the pinned darwin-arm64 reference host, and
// packages/avfilter/src/audio/darwin-libm.ts (darwinLog2, LOG2_TABLE) was compared with it.
// clang -O2 tools/libm-probe/darwin-log2.c -o darwin-log2 && printf '3fe0000000000000\n' | ./darwin-log2
// See docs/contributing/astats.md and tests/fixtures/darwin-libm/README.md.
#include <dlfcn.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static uint64_t bits(double x) { uint64_t u; memcpy(&u, &x, 8); return u; }
int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "table")) {
    const unsigned char *code = (const unsigned char *)dlsym(RTLD_DEFAULT, "log2");
    for (int j = 0; j < 129; j++) {
      uint64_t inv, entry;
      memcpy(&inv, code + 0x1c8 + 16 * j, 8);
      memcpy(&entry, code + 0x1c8 + 16 * j + 8, 8);
      printf("%016llx %016llx\n", (unsigned long long)inv, (unsigned long long)entry);
    }
    return 0;
  }
  char line[64];
  while (fgets(line, sizeof line, stdin)) {
    uint64_t u = strtoull(line, 0, 16);
    double x;
    memcpy(&x, &u, 8);
    volatile double vx = x;
    double r = log2(vx);
    printf("%016llx\n", (unsigned long long)bits(r));
  }
  return 0;
}
