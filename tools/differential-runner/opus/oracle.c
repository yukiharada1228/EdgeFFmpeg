/* Development-only Opus decoder oracle linked against the pinned static libavcodec/libavutil and the host libm.
 * "tables" dumps the CELT float tables (ff_celt_mean_energy, ff_celt_alpha_coef, ff_celt_beta_coef,
 * ff_celt_postfilter_taps, ff_celt_window_padded, ff_celt_window2, ff_opus_deemph_weights); "libm" evaluates the host's
 * exp2f and __sincosf_stret; "dsp" runs the av_tx AV_TX_FLOAT_MDCT inverse transforms ff_celt_init creates (scale
 * -1/32768, 120 .. 960 coefficients) and the OpusDSP kernels over a caller-supplied input file. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "config.h"
#include "libavutil/tx.h"
#include "libavutil/mem.h"
#include "libavcodec/opus/dsp.h"
#include "libavcodec/opus/tab.h"

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void get(FILE *in, void *data, size_t size) { if (fread(data, 1, size, in) != size) exit(8); }
static uint32_t get32(FILE *in) { uint32_t v; get(in, &v, 4); return v; }

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    FILE *out = fopen(argv[3], "wb");
    if (!out) return 3;
    if (!strcmp(argv[1], "tables")) {
        put(out, ff_celt_mean_energy, sizeof(float) * 25);
        put(out, ff_celt_alpha_coef, sizeof(float) * 4);
        put(out, ff_celt_beta_coef, sizeof(float) * 4);
        put(out, ff_celt_postfilter_taps, sizeof(float) * 9);
        put(out, ff_celt_window_padded, sizeof(float) * 136);
        put(out, ff_celt_window2, sizeof(float) * 120);
        put(out, ff_opus_deemph_weights, sizeof(float) * 16);
        fclose(out);
        return 0;
    }
    FILE *in = fopen(argv[2], "rb");
    if (!in) return 4;
    uint32_t count = get32(in);
    if (!strcmp(argv[1], "libm")) {
        /* Input: per case u8 kind, u32 n, n floats. 0: exp2f(x); 1: __sincosf_stret(x) as sin, cos. */
        for (uint32_t c = 0; c < count; c++) {
            uint8_t kind; get(in, &kind, 1);
            uint32_t n = get32(in);
            for (uint32_t i = 0; i < n; i++) {
                float x; get(in, &x, 4);
                volatile float v = x;
                if (kind == 0) { float r = exp2f(v); put(out, &r, 4); }
                else { struct __float2 r = __sincosf_stret(v); put(out, &r.__sinval, 4); put(out, &r.__cosval, 4); }
            }
        }
    } else if (!strcmp(argv[1], "dsp")) {
        /* Input: per case u8 kind and its payload:
         * 0 imdct: u32 len (120 .. 960), u32 stride, len*stride floats (scale -1/32768, as ff_celt_init);
         * 1 postfilter: u32 period, u32 len, gains[3], data[1024 + len] (filtered in place from data + 1024);
         * 2 deemphasis: u32 len, coeff, x[len] -> y[len] and the returned coefficient. */
        AVTXContext *tx[4];
        av_tx_fn fn[4];
        for (int i = 0; i < 4; i++) {
            const float scale = -1.0f / 32768;
            if (av_tx_init(&tx[i], &fn[i], AV_TX_FLOAT_MDCT, 1, 15 << (i + 3), &scale, 0) < 0) return 5;
        }
        OpusDSP dsp;
        ff_opus_dsp_init(&dsp);
        for (uint32_t c = 0; c < count; c++) {
            uint8_t kind; get(in, &kind, 1);
            if (kind == 0) {
                uint32_t len = get32(in), stride = get32(in);
                int index = len == 120 ? 0 : len == 240 ? 1 : len == 480 ? 2 : 3;
                float *src = av_malloc(sizeof(float) * len * stride), *dst = av_malloc(sizeof(float) * (len + 64));
                get(in, src, sizeof(float) * len * stride);
                fn[index](tx[index], dst, src, sizeof(float) * stride);
                put(out, dst, sizeof(float) * len);
                av_free(src); av_free(dst);
            } else if (kind == 1) {
                uint32_t period = get32(in), len = get32(in);
                float gains[4] = { 0 };
                get(in, gains, sizeof(float) * 3);
                float *data = av_malloc(sizeof(float) * (1024 + len + 16));
                get(in, data, sizeof(float) * (1024 + len));
                dsp.postfilter(data + 1024, period, gains, len);
                put(out, data, sizeof(float) * (1024 + len));
                av_free(data);
            } else if (kind == 2) {
                uint32_t len = get32(in);
                float coeff; get(in, &coeff, 4);
                float *x = av_malloc(sizeof(float) * (len + 16)), *y = av_malloc(sizeof(float) * (len + 16));
                get(in, x, sizeof(float) * len);
                float ret = dsp.deemphasis(y, x, coeff, ff_opus_deemph_weights, len);
                put(out, y, sizeof(float) * len);
                put(out, &ret, 4);
                av_free(x); av_free(y);
            } else return 6;
        }
        for (int i = 0; i < 4; i++) av_tx_uninit(&tx[i]);
    } else return 7;
    fclose(in);
    fclose(out);
    return 0;
}
