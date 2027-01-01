/* Development-only MP3 Layer III oracle linked against the pinned static
 * libavcodec. "tables" dumps the library's initialized tables; "dsp" runs
 * the library's exported DSP kernels over a caller-supplied input file.
 * Static decoder tables (expval, is_table_lsf) come from the pinned upstream
 * generator header and literal init code compiled against the host libm. */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include "config.h"
#include "libavcodec/mpegaudiodsp.h"
#include "libavcodec/dct32.h"
#include "libavcodec/mpegaudiodata.h"
#define BUILD_TABLES
#include "libavcodec/mpegaudio_tablegen.h"

#if ARCH_AARCH64 && HAVE_NEON
void ff_mpadsp_apply_window_float_neon(float *synth_buf, float *window, int *dither, float *samples, ptrdiff_t incr);
void ff_mpadsp_apply_window_fixed_neon(int32_t *synth_buf, int32_t *window, int *dither, int16_t *samples, ptrdiff_t incr);
#endif

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void get(FILE *in, void *data, size_t size) { if (fread(data, 1, size, in) != size) exit(8); }

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    MPADSPContext dsp;
    ff_mpadsp_init(&dsp);
    ff_mpa_synth_init_float();
    ff_mpa_synth_init_fixed();
    ff_mpegaudiodec_common_init_static();
    mpegaudio_tableinit();
    FILE *out = fopen(argv[3], "wb");
    if (!out) return 3;
    if (!strcmp(argv[1], "tables")) {
        float lsf_float[2][2][16];
        int32_t lsf_fixed[2][2][16];
        for (int i = 0; i < 16; i++)
            for (int j = 0; j < 2; j++) {
                int e = -(j + 1) * ((i + 1) >> 1), k = i & 1;
                double f = exp2(e / 4.0);
                lsf_float[j][k ^ 1][i] = (float)f;
                lsf_float[j][k][i] = 1.0f;
                lsf_fixed[j][k ^ 1][i] = (int)(f * (1 << 23) + 0.5);
                lsf_fixed[j][k][i] = (int)(1.0 * (1 << 23) + 0.5);
            }
        put(out, ff_table_4_3_value, sizeof(uint32_t) * TABLE_4_3_SIZE);
        put(out, ff_table_4_3_exp, TABLE_4_3_SIZE);
        put(out, expval_table_float, sizeof(expval_table_float));
        put(out, expval_table_fixed, sizeof(expval_table_fixed));
        put(out, ff_mdct_win_float, sizeof(ff_mdct_win_float));
        put(out, ff_mdct_win_fixed, sizeof(ff_mdct_win_fixed));
        put(out, ff_mpa_synth_window_float, sizeof(float) * 768);
        put(out, ff_mpa_synth_window_fixed, sizeof(int32_t) * 768);
        put(out, lsf_float, sizeof(lsf_float));
        put(out, lsf_fixed, sizeof(lsf_fixed));
    } else if (!strcmp(argv[1], "dsp")) {
        /* Input: u32 count, then per case: u8 kind, payload. */
        FILE *in = fopen(argv[2], "rb");
        uint32_t count;
        if (!in) return 4;
        get(in, &count, 4);
        for (uint32_t n = 0; n < count; n++) {
            uint8_t kind;
            get(in, &kind, 1);
            if (kind == 0 || kind == 1) { /* dct32 float / fixed */
                int32_t src[32], dst[32];
                get(in, src, sizeof(src));
                if (kind == 0) ff_dct32_float((float *)dst, (const float *)src);
                else ff_dct32_fixed(dst, src);
                put(out, dst, sizeof(dst));
            } else if (kind == 2 || kind == 3) { /* imdct36 blocks float / fixed */
                int32_t header[3], in576[576], buf[576], outv[576];
                get(in, header, sizeof(header));
                get(in, in576, sizeof(in576));
                get(in, buf, sizeof(buf));
                memset(outv, 0, sizeof(outv));
                if (kind == 2) ff_imdct36_blocks_float((float *)outv, (float *)buf, (float *)in576, header[0], header[1], header[2]);
                else ff_imdct36_blocks_fixed(outv, buf, in576, header[0], header[1], header[2]);
                put(out, outv, sizeof(outv));
                put(out, buf, sizeof(buf));
                put(out, in576, sizeof(in576));
            } else if (kind >= 4 && kind <= 7) { /* apply_window: 4 float C, 5 fixed C, 6 float neon, 7 fixed neon */
                int32_t synth[1024], dither;
                int32_t samples32[32];
                int16_t samples16[32];
                get(in, synth, sizeof(synth));
                get(in, &dither, 4);
                memset(samples32, 0, sizeof(samples32));
                memset(samples16, 0, sizeof(samples16));
                switch (kind) {
                case 4: ff_mpadsp_apply_window_float((float *)synth, ff_mpa_synth_window_float, &dither, (float *)samples32, 1); break;
                case 5: ff_mpadsp_apply_window_fixed(synth, ff_mpa_synth_window_fixed, &dither, samples16, 1); break;
#if ARCH_AARCH64 && HAVE_NEON
                case 6: ff_mpadsp_apply_window_float_neon((float *)synth, ff_mpa_synth_window_float, &dither, (float *)samples32, 1); break;
                case 7: ff_mpadsp_apply_window_fixed_neon(synth, ff_mpa_synth_window_fixed, &dither, samples16, 1); break;
#endif
                default: return 6;
                }
                if (kind == 4 || kind == 6) put(out, samples32, sizeof(samples32));
                else put(out, samples16, sizeof(samples16));
                put(out, &dither, 4);
                put(out, synth, sizeof(synth));
            } else return 5;
        }
        fclose(in);
    } else return 7;
    fclose(out);
    return 0;
}
