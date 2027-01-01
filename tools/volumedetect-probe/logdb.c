/* Records the host libm results af_volumedetect.c print_stats depends on, for tests/unit/volumedetect.test.ts.
 * logdb() is copied from the pinned libavfilter/af_volumedetect.c (FFmpeg 9.0.2, LGPL-2.1-or-later).
 * Build: cc -O2 -o .build/logdb tools/volumedetect-probe/logdb.c
 *   logdb 0: for |x| in 0..32768, the histdb index (int)logdb(x*x) and the max_volume text -logdb(x*x) as %.1f.
 *   logdb 1: every power in 0..2^30 whose mean_volume text changes within 8 ulp of -logdb(power), with the host text.
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define MAX_DB 91
static inline double logdb(uint64_t v)
{
    double d = v / (double)(0x8000 * 0x8000);
    if (!v)
        return MAX_DB;
    return -log10(d) * 10;
}
int main(int argc, char **argv)
{
    if (argc != 2)
        return 2;
    if (argv[1][0] == '0') {
        for (int x = 0; x <= 32768; x++)
            printf("%d %d %.1f\n", x, (int)logdb((uint64_t)x * x), -logdb((uint64_t)x * x));
        return 0;
    }
    char a[64], b[64], c[64];
    for (uint64_t v = 0; v <= (1ull << 30); v++) {
        double y = -logdb(v), lo = y, hi = y;
        for (int k = 0; k < 8; k++) {
            lo = nextafter(lo, -INFINITY);
            hi = nextafter(hi, INFINITY);
        }
        snprintf(a, sizeof(a), "%.1f", y);
        snprintf(b, sizeof(b), "%.1f", lo);
        snprintf(c, sizeof(c), "%.1f", hi);
        if (strcmp(a, b) || strcmp(a, c))
            printf("%llu %s\n", (unsigned long long)v, a);
    }
    return 0;
}
