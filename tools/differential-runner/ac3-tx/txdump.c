#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libavutil/tx.h"
#include "libavutil/cpu.h"
#include "libavutil/log.h"
#include "libavutil/float_dsp.h"
#include "libavutil/mem.h"
#define TX_FLOAT
#include "libavutil/tx_priv.h"
extern float ff_tx_tab_32_float[], ff_tx_tab_64_float[], ff_tx_tab_128_float[];
/* usage: txdump <nocpu> <len> [mdct|window|tables] */
int main(int argc, char **argv) {
    int nocpu = atoi(argv[1]), len = atoi(argv[2]);
    const char *mode = argc > 3 ? argv[3] : "mdct";
    if (nocpu) av_force_cpu_flags(0);
    if (getenv("TXDEBUG")) av_log_set_level(AV_LOG_TRACE);
    if (!strcmp(mode, "mdct") || !strcmp(mode, "tables")) {
        AVTXContext *tx; av_tx_fn fn; float scale = 1.0f;
        if (av_tx_init(&tx, &fn, AV_TX_FLOAT_MDCT, 1, len, &scale, 0) < 0) return 1;
        if (!strcmp(mode, "tables")) {
            fwrite(ff_tx_tab_32_float, 4, 9, stdout);
            fwrite(ff_tx_tab_64_float, 4, 17, stdout);
            fwrite(ff_tx_tab_128_float, 4, 33, stdout);
            fwrite(tx->exp, 8, len, stdout);          /* 2*len4 complex where len4 = len/2 */
            fwrite(tx->map, 4, len / 2, stdout);
            fwrite(tx->sub->map, 4, len / 2, stdout);
            return 0;
        }
        float *in = av_malloc(len * sizeof(float)), *out = av_malloc(len * sizeof(float));
        while (fread(in, sizeof(float), len, stdin) == (size_t)len) {
            fn(tx, out, in, sizeof(float));
            fwrite(out, sizeof(float), len, stdout);
        }
    } else if (!strcmp(mode, "window")) {
        AVFloatDSPContext *f = avpriv_float_dsp_alloc(0);
        float *s0 = av_malloc(len * 4), *s1 = av_malloc(len * 4), *w = av_malloc(8 * len), *d = av_malloc(8 * len);
        while (fread(s0, 4, len, stdin) == (size_t)len && fread(s1, 4, len, stdin) == (size_t)len && fread(w, 4, 2 * len, stdin) == (size_t)(2 * len)) {
            f->vector_fmul_window(d, s0, s1, w, len);
            fwrite(d, 4, 2 * len, stdout);
        }
    }
    return 0;
}
