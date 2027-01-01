/* Prints floor(log10(|v|)) of the host libm for each hexadecimal double read from stdin (av_ts_make_time_string2's precision).
 * Build: cc -O2 -o .build/log10 tools/volumedetect-probe/log10.c
 */
#include <math.h>
#include <stdio.h>
int main(void)
{
    double v;
    while (scanf("%la", &v) == 1)
        printf("%.0f\n", floor(log10(fabs(v))));
    return 0;
}
