/* Prints av_ts_make_time_string2 for each "ts num den" line read from stdin, for tests/fixtures/volumedetect-silencedetect/ts2timestr.json.
 * The function body is copied from the pinned libavutil/timestamp.c (FFmpeg 9.0.2, LGPL-2.1-or-later) and runs on the host libc/libm.
 * Build: cc -O2 -o .build/ts2timestr tools/volumedetect-probe/ts2timestr.c
 */
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#define AV_TS_MAX_STRING_SIZE 32
#define FFMIN(a, b) ((a) > (b) ? (b) : (a))
static char *ts_make_time_string2(char *buf, int64_t ts, int num, int den)
{
    double val = (num / (double)den) * ts;
    double log = (fpclassify(val) == FP_ZERO ? -INFINITY : floor(log10(fabs(val))));
    int precision = (isfinite(log) && log < 0) ? -log + 5 : 6;
    int last = snprintf(buf, AV_TS_MAX_STRING_SIZE, "%.*f", precision, val);
    last = FFMIN(last, AV_TS_MAX_STRING_SIZE - 1) - 1;
    for (; last && buf[last] == '0'; last--);
    for (; last && buf[last] != 'f' && (buf[last] < '0' || buf[0] > '9'); last--);
    buf[last + 1] = '\0';
    return buf;
}
int main(void)
{
    int64_t ts;
    int num, den;
    char buf[AV_TS_MAX_STRING_SIZE];
    while (scanf("%" SCNd64 " %d %d", &ts, &num, &den) == 3)
        printf("%s\n", ts_make_time_string2(buf, ts, num, den));
    return 0;
}
