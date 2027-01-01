/* Prints the host exp2(M_LOG2_10 * (x / 20)) of av_strtod's dB suffix (libavutil/eval.c, ff_exp10 in libavutil/ffmath.h) as %a
 * for each decimal read from stdin, for the silencedetect noise option.
 * Build: cc -O2 -o .build/db tools/volumedetect-probe/db.c
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
int main(void)
{
    char text[64];
    while (scanf("%63s", text) == 1)
        printf("%a\n", exp2(3.32192809488736234787 * (strtod(text, NULL) / 20)));
    return 0;
}
