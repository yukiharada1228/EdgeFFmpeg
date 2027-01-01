// Checks the operation sequences of packages/avcodec/src/opus/libm.ts (darwinExp2f, darwinSincosf) against the host's
// libsystem_m exp2f() and __sincosf_stret(): exp2f over every binary32 argument, sincosf over every argument with
// 2^-12 <= |x| < 120. It also prints the host exp2f table (128 binary64 words after the adrp/add pair of exp2f, offset
// 0x27000 + 0xb40 from its page on the pinned macOS 26.5 arm64 host) so that libm.ts's RN(2^(j/128)) table can be
// compared with it. Run on the pinned darwin-arm64 reference host (see docs/contributing/opus.md):
// clang -O2 -ffp-contract=off tools/libm-probe/darwin-opus.c -o darwin-opus && ./darwin-opus && ./darwin-opus table
#include <dlfcn.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
static double D(uint64_t u) { double d; memcpy(&d, &u, 8); return d; }
static uint64_t bits64(double d) { uint64_t u; memcpy(&u, &d, 8); return u; }
/* RN(2^(j/128)) minus j << 45, as the host stores it (the integer part is added to the exponent with the index). */
static uint64_t table(int j) { return bits64(exp2((double)j / 128)) - ((uint64_t)j << 45); }
static float exp2f_model(float x, const uint64_t *T) {
  uint32_t w; memcpy(&w, &x, 4);
  if (((w >> 23) & 0xff) >= 0x87) return (x >= 0 || isnan(x)) ? x * 3.40282347e38f : 0.0f;
  double d = x, S = D(0x42c8000000000000ull), d2 = d + S, n = d2 - S, r = d - n;
  uint64_t k; memcpy(&k, &d2, 8);
  double scale = D(T[k & 0x7f] + (k << 45));
  double p = fma(D(0x3fcebfbdff30d656ull), r, D(0x3fe62e4453e10daeull)) * r;
  return (float)fma(p, scale, scale);
}
static const uint64_t SC[10] = {0xc02c3d3ee4f8713full, 0xc020bc0396540c13ull, 0xc02ef09ab49e3a5bull, 0xc02d6f5ade6c8c37ull, 0x3f24bc899499342cull,
                                0x3f4d9c364e9721d5ull, 0x40444921a30f0d80ull, 0x401d78212789bc11ull, 0x406e97264e36bd93ull, 0x4062c6b9c7f88fa0ull};
static void sincosf_model(float x, float *s, float *c) {
  double d2 = (double)x * D(0x3fe45f306dc9c883ull), q = nearbyint(d2), f = d2 - q, f2 = f * f;
  double v50 = fma(f2, f2 + D(SC[0]), D(SC[6])), v51 = fma(f2, f2 + D(SC[1]), D(SC[7]));
  double v60 = fma(f2, f2 + D(SC[2]), D(SC[8])), v61 = fma(f2, f2 + D(SC[3]), D(SC[9]));
  float odd = (float)(f * D(SC[4]) * v50 * v60), even = (float)(D(SC[5]) * v51 * v61);
  long quadrant = (long)q;
  if (quadrant & 2) { odd = -odd; even = -even; }
  if (quadrant & 1) { *s = even; *c = -odd; } else { *s = odd; *c = even; }
}
int main(int argc, char **argv) {
  const unsigned char *code = (const unsigned char *)dlsym(RTLD_DEFAULT, "exp2f");
  const uint64_t *host = (const uint64_t *)((((uintptr_t)code) & ~(uintptr_t)0xfff) + 0x27000 + 0xb40);
  uint64_t T[128];
  for (int j = 0; j < 128; j++) T[j] = table(j);
  if (argc > 1 && !strcmp(argv[1], "table")) {
    int same = 0;
    for (int j = 0; j < 128; j++) { printf("%3d %016llx %016llx\n", j, (unsigned long long)host[j], (unsigned long long)T[j]); same += host[j] == T[j]; }
    printf("%d of 128 entries equal\n", same);
    return same == 128 ? 0 : 1;
  }
  uint64_t bad = 0, checked = 0;
  for (uint64_t u = 0; u <= 0xffffffffull; u++) {
    uint32_t b = (uint32_t)u; float x; memcpy(&x, &b, 4);
    volatile float v = x;
    float a = exp2f(v), m = exp2f_model(x, host);
    if (memcmp(&a, &m, 4) && !(isnan(a) && isnan(m))) bad++;
    checked++;
  }
  printf("exp2f: %llu arguments, %llu differ\n", (unsigned long long)checked, (unsigned long long)bad);
  uint64_t bad2 = 0, checked2 = 0;
  for (uint32_t b = 0x39800000u;; b++) {
    float x; memcpy(&x, &b, 4);
    if (!(x < 120.0f)) break;
    for (int sign = 0; sign < 2; sign++) {
      float y = sign ? -x : x, s, c; volatile float v = y;
      struct __float2 r = __sincosf_stret(v);
      sincosf_model(y, &s, &c);
      if (memcmp(&r.__sinval, &s, 4) || memcmp(&r.__cosval, &c, 4)) bad2++;
      checked2++;
    }
  }
  printf("sincosf: %llu arguments, %llu differ\n", (unsigned long long)checked2, (unsigned long long)bad2);
  return bad || bad2;
}
