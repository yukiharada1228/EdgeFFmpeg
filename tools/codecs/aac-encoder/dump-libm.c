#include <math.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <dlfcn.h>
// Dump the darwin-arm64 libsystem_m tables and constants behind expf/exp2f/logf/powf/atanf
// (located through the ADRP page + immediate each routine uses) so the port reproduces the
// reference platform float libm bit for bit.
static const uint8_t *fn(const char *n) { return (const uint8_t *)((uintptr_t)dlsym(RTLD_DEFAULT, n) & 0x0000ffffffffffffull); }
static const uint64_t *adrp(const uint8_t *f, int off, int pages, int add) {
  uintptr_t pc = (uintptr_t)f + off; return (const uint64_t *)((pc & ~(uintptr_t)4095) + (uintptr_t)pages * 4096 + add);
}
static void arr(const char *name, const uint64_t *p, int n, int last) {
  printf("\"%s\":[", name); for (int i = 0; i < n; i++) printf("%s\"%016llx\"", i ? "," : "", (unsigned long long)p[i]); printf("]%s\n", last ? "" : ",");
}
int main(void) {
  const uint64_t *e = adrp(fn("expf"), 0x34, 40, 0xb40);
  const uint64_t *e2 = adrp(fn("exp2f"), 0x30, 39, 0xb40);
  const uint64_t *ep = adrp(fn("powf"), 0xd4, 44, 0xb40);
  if (e != e2 || e != ep) { fprintf(stderr, "exp tables differ\n"); return 1; }
  const uint64_t *l = adrp(fn("logf"), 0x38, 42, 0xfe0);
  const uint64_t *pl = adrp(fn("powf"), 0x68, 45, 0x790);
  const uint32_t *at = (const uint32_t *)fn("atanf");
  printf("{\n");
  arr("exp_tab", e, 128, 0);
  arr("exp_coef_m4", e - 4, 4, 0);
  arr("logf_coef", l, 4, 0);
  arr("logf_tab", l + 4, 2 * 129, 0);
  arr("powf_coef", pl - 4, 4, 0);
  arr("powf_tab", pl, 2 * 128, 0);
  printf("\"atanf_words\":["); for (int i = 0; i < 0x200 / 4; i++) printf("%s%u", i ? "," : "", at[i]); printf("]\n}\n");
  return 0;
}
