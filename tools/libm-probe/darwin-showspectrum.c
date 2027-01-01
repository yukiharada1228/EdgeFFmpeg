// Records what avf_showspectrum.c takes from the host libm on the pinned darwin-arm64 reference host (macOS 26.5, Darwin 25.5.0):
// the float functions expf, exp2f, log10f, log2f, powf(x, 0.2f), sinf, cosf, __sincosf_stret, atan2f and hypotf, the binary64
// cos() of window_func.h, and the window tables themselves.
//   ./darwin-showspectrum values   one line per recorded argument: "<fn> <argument words> <result words>" (hex). For each
//                                  float function: the arguments on a stride of its domain where the host result differs from
//                                  (float)<binary64 function>(x) (the naive evaluation), then a regular sample.
//   ./darwin-showspectrum windows  "<win_func> <N> <fnv1a-32 of the binary32 table>" for window_func.h's rect, hanning,
//                                  hamming, blackman, bartlett and welch at N = 64 .. 131072, compiled from the pinned header.
//   ./darwin-showspectrum tables   the constants and tables packages/avfilter/src/showspectrum-libm-tables.ts lists, read from
//                                  the loaded libsystem_m at their offsets from the function entry points on this host build
//                                  (found with dyld_info -disassemble /usr/lib/system/libsystem_m.dylib), one word per line.
//   ./darwin-showspectrum blocks <fn> <first> <last>  fnv1a-32 of the results over every float bit pattern in [first, last],
//                                  one line per 2^20 arguments: the whole-domain comparison the ports were checked with.
// tests/fixtures/darwin-libm/showspectrum.json was derived from "values" and "windows"; tests/unit/showspectrum.test.ts compares
// packages/avfilter/src/showspectrum-libm.ts and generateShowSpectrumWindow with it.
//   clang -O3 -fno-math-errno -fno-signed-zeros -I upstream/ffmpeg -I .build/reference tools/libm-probe/darwin-showspectrum.c \
//     -o darwin-showspectrum   (the reference build's optimisation and floating-point flags, so window_func.h contracts the same)
// See docs/contributing/showspectrum.md and docs/contributing/darwin-libm.md.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>
// window_func.h calls av_bessel_i0 for the kaiser window only, which is not recorded here.
double av_bessel_i0(double x);
#include "libavfilter/window_func.h"
double av_bessel_i0(double x) { (void)x; abort(); }
void av_log(void *avcl, int level, const char *fmt, ...) { (void)avcl; (void)level; (void)fmt; abort(); }
static float fb(uint32_t u) { float f; memcpy(&f, &u, 4); return f; }
static uint32_t bf(float f) { uint32_t u; if (f != f) return 0x7fc00000u; memcpy(&u, &f, 4); return u; }
static uint64_t bd(double d) { uint64_t u; memcpy(&u, &d, 8); return u; }
static float p02(float x) { return powf(x, 0.2f); }
static double p02d(double x) { return pow(x, (double)0.2f); }
static float sc_s(float x) { return __sincosf_stret(x).__sinval; }
static float sc_c(float x) { return __sincosf_stret(x).__cosval; }
static float f_sin(float x) { return sinf(x); }
static float f_cos(float x) { return cosf(x); }
struct unary { const char *name; float (*f)(float); double (*d)(double); uint32_t first, last, stride; int both_signs; };
static const struct unary unaries[] = {
    { "expf", expf, exp, 0x00000000u, 0x42fe0000u, 2053, 1 },
    { "exp2f", exp2f, exp2, 0x00000000u, 0x437e0000u, 2053, 1 },
    { "log10f", log10f, log10, 0x00000001u, 0x7f7fffffu, 1, 0 },
    { "log2f", log2f, log2, 0x00000001u, 0x7f7fffffu, 1, 0 },
    { "pow02", p02, p02d, 0x00000000u, 0x3f800000u, 2053, 0 },
    { "sinf", f_sin, sin, 0x00000000u, 0x4a000000u, 2053, 1 },
    { "cosf", f_cos, cos, 0x00000000u, 0x4a000000u, 2053, 1 },
    { "sincosf_sin", sc_s, sin, 0x00000000u, 0x4a000000u, 2053, 1 },
    { "sincosf_cos", sc_c, cos, 0x00000000u, 0x4a000000u, 2053, 1 },
};
static uint32_t state = 0x9e3779b9u;
static uint32_t next(void) { state ^= state << 13; state ^= state >> 17; state ^= state << 5; return state; }
static void values(void) {
    for (unsigned k = 0; k < sizeof unaries / sizeof unaries[0]; k++) {
        const struct unary *u = &unaries[k];
        int differing = 0;
        for (uint64_t b = u->first; differing < 300 && b <= u->last; b += u->stride) {
            for (int sign = 0; sign <= u->both_signs && differing < 300; sign++) {
                uint32_t bits = (uint32_t)b | (sign ? 0x80000000u : 0);
                volatile float x = fb(bits);
                float r = u->f(x);
                if (bf(r) != bf((float)u->d((double)x))) { printf("%s %08x %08x\n", u->name, bits, bf(r)); differing++; }
            }
        }
        for (int i = 0; i < 200; i++) {
            uint32_t bits = u->first + (uint32_t)((uint64_t)next() * (uint64_t)(u->last - u->first) >> 32);
            if (u->both_signs && (i & 1)) bits |= 0x80000000u;
            volatile float x = fb(bits);
            printf("%s %08x %08x\n", u->name, bits, bf(u->f(x)));
        }
    }
    for (int i = 0; i < 600; i++) {
        uint32_t a = next(), b = next();
        if (i < 300) { a = (a & 0x807fffffu) | ((100u + a % 60u) << 23); b = (b & 0x807fffffu) | ((100u + b % 60u) << 23); }
        volatile float y = fb(a), x = fb(b);
        printf("atan2f %08x %08x %08x\n", a, b, bf(atan2f(y, x)));
        printf("hypotf %08x %08x %08x\n", a, b, bf(hypotf(y, x)));
    }
    for (int i = 0; i < 400; i++) {
        volatile double x = ldexp((double)(next() & 0xffffff), -(int)(6 + next() % 24)) + (i < 200 ? 0 : next() % 100000);
        printf("cos %016llx %016llx\n", (unsigned long long)bd(x), (unsigned long long)bd(cos(x)));
    }
}
static void windows(void) {
    static const int kinds[] = { WFUNC_RECT, WFUNC_HANNING, WFUNC_HAMMING, WFUNC_BLACKMAN, WFUNC_BARTLETT, WFUNC_WELCH };
    for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
        for (int n = 64; n <= 131072; n *= 2) {
            float *lut = malloc(n * sizeof(float)), overlap;
            generate_window_func(lut, n, kinds[k], &overlap);
            uint32_t h = 2166136261u;
            for (int i = 0; i < n; i++) h = (h ^ bf(lut[i])) * 16777619u;
            printf("%d %d %08x %08x\n", kinds[k], n, h, bf(overlap));
            free(lut);
        }
    }
}
static float named(const char *name, float x) {
    for (unsigned k = 0; k < sizeof unaries / sizeof unaries[0]; k++) if (!strcmp(unaries[k].name, name)) return unaries[k].f(x);
    fprintf(stderr, "unknown function %s\n", name); exit(2);
}
struct section { const char *name, *symbol; long offset; int words; };
static const struct section sections[] = {
    { "EXP2_TAIL then EXP2_TABLE", "expf", 0x28060, 132 }, { "EXPF_CONSTANTS", "expf", 0xa0, 2 },
    { "LOG10F_TABLE", "log10f", 0xf0, 134 }, { "LOG2F_TABLE", "log2f", 0xe0, 134 }, { "POWF_LOG_TABLE", "powf", 0x2c8d0, 260 },
    { "SINF_CONSTANTS", "sinf", 0x2d0, 19 }, { "SINF_REDUCTION", "sinf", 0x368, 128 }, { "SINCOSF_POLY", "sinf", 0x768, 10 },
    { "ATAN2F_POLY", "atan2f", 0x220, 9 }, { "ATAN2F_CONSTANTS", "atan2f", 0x268, 10 },
};
static void tables(void) {
    void *libm = dlopen("/usr/lib/libSystem.B.dylib", RTLD_NOW);
    for (unsigned k = 0; k < sizeof sections / sizeof sections[0]; k++) {
        const uint8_t *at = (const uint8_t *)dlsym(libm, sections[k].symbol) + sections[k].offset;
        printf("== %s\n", sections[k].name);
        for (int i = 0; i < sections[k].words; i++) { uint64_t u; memcpy(&u, at + 8 * i, 8); printf("%016llx\n", (unsigned long long)u); }
    }
}
int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "tables")) { tables(); return 0; }
    if (argc == 2 && !strcmp(argv[1], "values")) { values(); return 0; }
    if (argc == 2 && !strcmp(argv[1], "windows")) { windows(); return 0; }
    if (argc == 5 && !strcmp(argv[1], "blocks")) {
        uint64_t a = strtoull(argv[3], 0, 16), b = strtoull(argv[4], 0, 16), start = a;
        uint32_t h = 2166136261u;
        for (uint64_t u = a; u <= b; u++) {
            volatile float x = fb((uint32_t)u);
            h = (h ^ bf(named(argv[2], x))) * 16777619u;
            if (((u - a + 1) & ((1u << 20) - 1)) == 0 || u == b) { printf("%08llx %08x\n", (unsigned long long)start, h); h = 2166136261u; start = u + 1; }
        }
        return 0;
    }
    fprintf(stderr, "usage: %s values | windows | tables | blocks <fn> <first> <last>\n", argv[0]);
    return 2;
}
