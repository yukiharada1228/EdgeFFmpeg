/* Evaluates libm calls on the host, one per line: "<fn> <hex64> [<hex64>]" -> "<hex64> [<hex64>]".
 * Built and run by generate.mjs on the reference platform (macOS arm64), whose libSystem libm the pinned
 * Native binary links dynamically. sincos is __sincos_stret and exp10 is __exp10, the entry points clang emits. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
static double d(unsigned long long x) { double v; memcpy(&v, &x, 8); return v; }
static unsigned long long h(double v) { unsigned long long x; memcpy(&x, &v, 8); return x; }
int main(void) {
  char fn[16]; unsigned long long a, b;
  while (scanf("%15s %llx %llx", fn, &a, &b) == 3) {
    if (!strcmp(fn, "sincos")) { struct __double2 p = __sincos_stret(d(a)); printf("%016llx %016llx\n", h(p.__sinval), h(p.__cosval)); }
    else if (!strcmp(fn, "exp10")) printf("%016llx\n", h(__exp10(d(a))));
    else if (!strcmp(fn, "pow")) printf("%016llx\n", h(pow(d(a), d(b))));
    else if (!strcmp(fn, "hypot")) printf("%016llx\n", h(hypot(d(a), d(b))));
    else return 2;
    fflush(stdout);
  }
  return 0;
}
