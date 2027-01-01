/* Development-only MPEG audio Layer II encoder oracle. It compiles the pinned
 * libavcodec/mpegaudioenc.c (both ff_mp2_encoder and ff_mp2fixed_encoder)
 * into this translation unit, so mpa_encode_init and its tables are the
 * reference's own code and libm, linked against the pinned static
 * libavcodec. "init" writes, little-endian, for is_fixed 0 then 1 and for
 * every channel count, CODEC_SAMPLERATES rate and requested bit rate of the
 * grid below: the init status, avctx->bit_rate (int64), avctx->frame_size,
 * avctx->initial_padding, lsf, freq_index, bitrate_index, frame_size (bits),
 * frame_frac_incr, sblimit and the allocation table index. It then writes the
 * stream-independent tables of one successful context: filter_bank,
 * scale_factor_table, scale_diff_table, total_quant_bits, then
 * scale_factor_shift and scale_factor_mult (fixed) and scale_factor_inv_table
 * (float). */
#include <stdio.h>
#include <stdlib.h>
#include "libavcodec/mpegaudioenc.c"

static void put(FILE *out, const void *data, size_t size) { if (fwrite(data, 1, size, out) != size) exit(9); }
static void put32(FILE *out, int32_t v) { put(out, &v, 4); }
static void put64(FILE *out, int64_t v) { put(out, &v, 8); }

static const int64_t bitrates[] = { 0, 1, 999, 8000, 16000, 24000, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000,
    128000, 144000, 160000, 160999, 176000, 192000, 224000, 256000, 288000, 320000, 352000, 384000, 416000, 448000,
    200000, 4294967296LL + 64000, 4294967296LL * 3 + 192500, 2147483647LL, 2147483648LL + 128000 };

int main(int argc, char **argv) {
    static const int rates[6] = { 44100, 48000, 32000, 22050, 24000, 16000 };
    MpegAudioContext *kept[2] = { NULL, NULL };
    FILE *out;
    if (argc != 3 || strcmp(argv[1], "init")) return 2;
    out = fopen(argv[2], "wb");
    if (!out) return 3;
    for (int fixed = 0; fixed < 2; fixed++)
        for (int ch = 1; ch <= 2; ch++)
            for (int r = 0; r < 6; r++)
                for (size_t b = 0; b < sizeof(bitrates) / sizeof(bitrates[0]); b++) {
                    AVCodecContext *avctx = avcodec_alloc_context3(NULL);
                    MpegAudioContext *s = av_mallocz(sizeof(*s));
                    int ret, table = -1;
                    if (!avctx || !s) return 4;
                    avctx->priv_data = s;
                    avctx->sample_rate = rates[r];
                    avctx->bit_rate = bitrates[b];
                    av_channel_layout_default(&avctx->ch_layout, ch);
                    av_log_set_level(AV_LOG_QUIET);
                    ret = fixed ? mpa_fixed_encode_init(avctx) : mpa_encode_init(avctx);
                    if (ret >= 0)
                        for (int t = 0; t < 5; t++)
                            if (s->alloc_table == ff_mpa_alloc_tables[t] && s->sblimit == ff_mpa_sblimit_table[t])
                                table = t;
                    put32(out, ret);
                    put64(out, avctx->bit_rate);
                    put32(out, avctx->frame_size);
                    put32(out, avctx->initial_padding);
                    put32(out, ret < 0 ? -1 : s->lsf);
                    put32(out, ret < 0 ? -1 : s->freq_index);
                    put32(out, ret < 0 ? -1 : s->bitrate_index);
                    put32(out, ret < 0 ? -1 : s->frame_size);
                    put32(out, ret < 0 ? -1 : s->frame_frac_incr);
                    put32(out, ret < 0 ? -1 : s->sblimit);
                    put32(out, table);
                    if (ret >= 0 && !kept[fixed]) kept[fixed] = s;
                    else av_free(s);
                    avctx->priv_data = NULL;
                    avcodec_free_context(&avctx);
                }
    if (!kept[0] || !kept[1]) return 5;
    put(out, kept[0]->filter_bank, sizeof(kept[0]->filter_bank));
    put(out, kept[0]->scale_factor_table, sizeof(kept[0]->scale_factor_table));
    put(out, kept[0]->scale_diff_table, sizeof(kept[0]->scale_diff_table));
    put(out, kept[0]->total_quant_bits, sizeof(kept[0]->total_quant_bits));
    put(out, kept[1]->scale_factor_shift, sizeof(kept[1]->scale_factor_shift));
    put(out, kept[1]->scale_factor_mult, sizeof(kept[1]->scale_factor_mult));
    put(out, kept[0]->scale_factor_inv_table, sizeof(kept[0]->scale_factor_inv_table));
    return fclose(out) ? 6 : 0;
}
