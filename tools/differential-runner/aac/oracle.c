/* Development-only AAC-LC float decoder oracle linked against the pinned
 * static libavcodec/libavutil. "tables" dumps the decoder's initialized
 * float tables (ff_cbrt_tab, ff_aac_pow2sf_tab, the KBD and sine windows);
 * "dsp" runs av_tx AV_TX_FLOAT_MDCT inverse transforms (the codelets the
 * decoder selects) and the AVFloatDSPContext kernels the decoder calls over
 * a caller-supplied input file. */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "config.h"
#include "libavutil/tx.h"
#include "libavutil/float_dsp.h"
#include "libavutil/mem.h"
#include "libavcodec/aactab.h"
#include "libavcodec/sinewin.h"
#include "libavcodec/kbdwin.h"

extern union CBRT { uint32_t cbrt_tab[1 << 13]; double tmp[1 << 12]; } ff_cbrt_tab_internal;
void ff_cbrt_tableinit(void);

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void get(FILE *in, void *data, size_t size) { if (fread(data, 1, size, in) != size) exit(8); }

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    FILE *out = fopen(argv[3], "wb");
    if (!out) return 3;
    if (!strcmp(argv[1], "tables")) {
        ff_cbrt_tableinit();
        ff_aac_float_common_init();
        put(out, ff_cbrt_tab_internal.cbrt_tab, sizeof(uint32_t) * (1 << 13));
        put(out, ff_aac_pow2sf_tab, sizeof(float) * 428);
        put(out, ff_aac_kbd_long_1024, sizeof(float) * 1024);
        put(out, ff_aac_kbd_short_128, sizeof(float) * 128);
        put(out, ff_sine_1024, sizeof(float) * 1024);
        put(out, ff_sine_128, sizeof(float) * 128);
    } else if (!strcmp(argv[1], "dsp")) {
        /* Input: u32 count, then per case u8 kind and its payload:
         * 0 imdct1024: 1024 floats; 1 imdct128: 128 floats;
         * 2 vector_fmul_window: u32 len, src0[len], src1[len], win[2len];
         * 3 scalarproduct: u32 len, a[len], b[len];
         * 4 butterflies: u32 len, a[len], b[len];
         * 5 vector_fmul_scalar: u32 len, a[len], f32 scalar. */
        FILE *in = fopen(argv[2], "rb");
        if (!in) return 4;
        AVTXContext *m1024, *m128;
        av_tx_fn f1024, f128;
        float s1024 = (1.0 / 1024) / 32768.0f, s128 = (1.0 / 128) / 32768.0f;
        if (av_tx_init(&m1024, &f1024, AV_TX_FLOAT_MDCT, 1, 1024, &s1024, 0) < 0) return 5;
        if (av_tx_init(&m128, &f128, AV_TX_FLOAT_MDCT, 1, 128, &s128, 0) < 0) return 5;
        AVFloatDSPContext *fdsp = avpriv_float_dsp_alloc(0);
        if (!fdsp) return 6;
        uint32_t count;
        get(in, &count, 4);
        float *a = av_malloc(4 * 4096), *b = av_malloc(4 * 4096), *c = av_malloc(4 * 4096), *d = av_malloc(4 * 4096);
        for (uint32_t n = 0; n < count; n++) {
            uint8_t kind;
            uint32_t len;
            get(in, &kind, 1);
            switch (kind) {
            case 0: get(in, a, 4 * 1024); f1024(m1024, b, a, sizeof(float)); put(out, b, 4 * 1024); break;
            case 1: get(in, a, 4 * 128); f128(m128, b, a, sizeof(float)); put(out, b, 4 * 128); break;
            case 2:
                get(in, &len, 4); if (len > 1024) return 7;
                get(in, a, 4 * len); get(in, b, 4 * len); get(in, c, 8 * len);
                fdsp->vector_fmul_window(d, a, b, c, len); put(out, d, 8 * len); break;
            case 3: {
                get(in, &len, 4); if (len > 4096) return 7;
                get(in, a, 4 * len); get(in, b, 4 * len);
                float r = fdsp->scalarproduct_float(a, b, len); put(out, &r, 4); break;
            }
            case 4:
                get(in, &len, 4); if (len > 4096) return 7;
                get(in, a, 4 * len); get(in, b, 4 * len);
                fdsp->butterflies_float(a, b, len); put(out, a, 4 * len); put(out, b, 4 * len); break;
            case 5: {
                float s;
                get(in, &len, 4); if (len > 4096) return 7;
                get(in, a, 4 * len); get(in, &s, 4);
                fdsp->vector_fmul_scalar(b, a, s, len); put(out, b, 4 * len); break;
            }
            default: return 10;
            }
        }
        fclose(in);
    } else return 11;
    return fclose(out) ? 12 : 0;
}
