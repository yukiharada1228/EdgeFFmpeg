/* Development-only MPEG audio Layer I/II oracle (fixed instantiation). It
 * compiles the pinned libavcodec/mpegaudiodec_fixed.c (and with it
 * mpegaudiodec_template.c) into this translation unit, so the template's
 * static tables and unscale helpers are the reference's own code, linked
 * against the pinned static libavcodec. "tables" writes, little-endian:
 * scale_factor_mult, scale_factor_mult2, ff_scale_factor_modshift, the three
 * ff_division_tabs, ff_mpa_quant_steps/bits, ff_mpa_sblimit_table, the five
 * allocation tables walked over their subbands, ff_mpa_l2_select_table over
 * every header combination, l2_unscale_group exhaustively and l1_unscale over
 * a mantissa grid for every allocation and scale factor. */
#include <stdio.h>
#include <stdlib.h>
#include "libavcodec/mpegaudiodec_fixed.c"

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void put32(FILE *out, int32_t v) { put(out, &v, 4); }

int main(int argc, char **argv) {
    static const int freqs[9] = { 44100, 48000, 32000, 22050, 24000, 16000, 11025, 12000, 8000 };
    FILE *out;
    if (argc != 4 || strcmp(argv[1], "tables")) return 2;
    decode_init_static();
    out = fopen(argv[3], "wb");
    if (!out) return 3;
    put(out, scale_factor_mult, sizeof(scale_factor_mult));
    put(out, scale_factor_mult2, sizeof(scale_factor_mult2));
    put(out, ff_scale_factor_modshift, sizeof(ff_scale_factor_modshift));
    put(out, ff_division_tabs[0], sizeof(int16_t) << 6);
    put(out, ff_division_tabs[1], sizeof(int16_t) << 8);
    put(out, ff_division_tabs[3], sizeof(int16_t) << 11);
    put(out, ff_mpa_quant_steps, sizeof(int) * 17);
    put(out, ff_mpa_quant_bits, sizeof(int) * 17);
    put(out, ff_mpa_sblimit_table, sizeof(int) * 5);
    for (int t = 0; t < 5; t++) {
        const unsigned char *table = ff_mpa_alloc_tables[t];
        int j = 0;
        for (int i = 0; i < ff_mpa_sblimit_table[t]; i++)
            j += 1 << table[j];
        put32(out, j);
        put(out, table, j);
    }
    for (int lsf = 0; lsf < 2; lsf++)
        for (int b = 1; b < 15; b++)
            for (int ch = 1; ch <= 2; ch++)
                for (int f = 0; f < 9; f++)
                    put32(out, ff_mpa_l2_select_table(ff_mpa_bitrate_tab[lsf][1][b], ch, freqs[f], lsf));
    for (int s = 0; s < 3; s++)
        for (int mant = 0; mant < 16; mant++)
            for (int sf = 0; sf < 64; sf++)
                put32(out, l2_unscale_group(s == 0 ? 3 : s == 1 ? 5 : 9, mant, sf));
    for (int n = 1; n < 16; n++)
        for (int sf = 0; sf < 64; sf++)
            for (int k = 0; k <= 32; k++)
                put32(out, l1_unscale(n, (int)(((int64_t)k * ((1 << (n + 1)) - 1)) / 32), sf));
    return fclose(out) ? 4 : 0;
}
