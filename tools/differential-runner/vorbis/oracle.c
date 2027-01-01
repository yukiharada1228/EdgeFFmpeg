/* Development-only Vorbis decoder oracle linked against the pinned static
 * libavcodec/libavutil. "tables" dumps the decoder's float tables
 * (ff_vorbis_vwin[0..7] and ff_vorbis_floor1_inverse_db_table); "dsp" runs
 * the av_tx AV_TX_FLOAT_MDCT inverse transforms vorbis_parse_id_hdr creates
 * (scale -1, lengths 32 .. 4096), the VorbisDSPContext inverse coupling and
 * the AVFloatDSPContext kernels the decoder calls over a caller-supplied
 * input file. */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "config.h"
#include "libavutil/tx.h"
#include "libavutil/float_dsp.h"
#include "libavutil/mem.h"
#include "libavcodec/vorbis_data.h"
#include "libavcodec/vorbisdsp.h"

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void get(FILE *in, void *data, size_t size) { if (fread(data, 1, size, in) != size) exit(8); }

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    FILE *out = fopen(argv[3], "wb");
    if (!out) return 3;
    if (!strcmp(argv[1], "tables")) {
        for (int i = 0; i < 8; i++) put(out, ff_vorbis_vwin[i], sizeof(float) * (32 << i));
        put(out, ff_vorbis_floor1_inverse_db_table, sizeof(float) * 256);
    } else if (!strcmp(argv[1], "dsp")) {
        /* Input: u32 count, then per case u8 kind and its payload:
         * 0 imdct: u32 len (32 .. 4096), len floats (scale -1, as vorbis_parse_id_hdr);
         * 1 inverse coupling: u32 len, mag[len], ang[len];
         * 2 vector_fmul: u32 len, a[len], b[len];
         * 3 vector_fmul_window: u32 len, src0[len], src1[len], win[2len]. */
        FILE *in = fopen(argv[2], "rb");
        if (!in) return 4;
        AVTXContext *mdct[8];
        av_tx_fn fn[8];
        for (int i = 0; i < 8; i++) {
            float scale = -1.0;
            if (av_tx_init(&mdct[i], &fn[i], AV_TX_FLOAT_MDCT, 1, 32 << i, &scale, 0) < 0) return 5;
        }
        AVFloatDSPContext *fdsp = avpriv_float_dsp_alloc(0);
        if (!fdsp) return 6;
        VorbisDSPContext vdsp;
        ff_vorbisdsp_init(&vdsp);
        uint32_t count;
        get(in, &count, 4);
        float *a = av_malloc(4 * 8192), *b = av_malloc(4 * 8192), *c = av_malloc(4 * 8192), *d = av_malloc(4 * 8192);
        for (uint32_t n = 0; n < count; n++) {
            uint8_t kind;
            uint32_t len;
            get(in, &kind, 1);
            get(in, &len, 4);
            if (len > 4096 || !len || len % 4) return 7;
            switch (kind) {
            case 0: {
                int index = -1;
                for (int i = 0; i < 8; i++) if ((32u << i) == len) index = i;
                if (index < 0) return 7;
                get(in, a, 4 * len); fn[index](mdct[index], b, a, sizeof(float)); put(out, b, 4 * len); break;
            }
            case 1:
                get(in, a, 4 * len); get(in, b, 4 * len);
                vdsp.vorbis_inverse_coupling(a, b, len); put(out, a, 4 * len); put(out, b, 4 * len); break;
            case 2:
                get(in, a, 4 * len); get(in, b, 4 * len);
                fdsp->vector_fmul(c, a, b, len); put(out, c, 4 * len); break;
            case 3:
                get(in, a, 4 * len); get(in, b, 4 * len); get(in, c, 8 * len);
                fdsp->vector_fmul_window(d, a, b, c, len); put(out, d, 8 * len); break;
            default: return 10;
            }
        }
        fclose(in);
    } else return 11;
    return fclose(out) ? 12 : 0;
}
