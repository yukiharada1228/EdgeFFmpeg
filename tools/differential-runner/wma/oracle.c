/* Development-only WMA v1/v2 decoder oracle linked against the pinned static
 * libavcodec/libavutil. "init" opens the native wmav1/wmav2 decoder for the
 * given stream parameters and prints the WMACodecContext state that
 * ff_wma_init and wma_decode_init compute (block sizes, band tables, noise and
 * LSP tables, the sine windows the decoder points at) as JSON, floats as
 * binary32 bit patterns.
 * "mdct" runs the AV_TX_FULL_IMDCT context the decoder creates (scale 1/32768)
 * over count blocks of len floats read from a file and writes 2*len floats per
 * block.
 * "exp10" prints the bit patterns of ff_exp10(i * 0.05) (libavutil/ffmath.h:
 * exp2(M_LOG2_10 * x) of the host libm), which wmadec.c applies to total_gain
 * and the high-band gains, for every integer i in [from, to].
 * Usage: native init <1|2> <sample_rate> <channels> <bit_rate> <block_align> <flags2>
 *        native mdct <len> <input> <output>
 *        native exp10 <from> <to> */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "config.h"
#include "libavcodec/avcodec.h"
#include "libavcodec/wma.h"
#include "libavutil/channel_layout.h"
#include "libavutil/mem.h"
#include "libavutil/tx.h"
#include "libavutil/ffmath.h"

static void ints(const char *name, const int *v, int n, int last) {
    printf("\"%s\":[", name);
    for (int i = 0; i < n; i++) printf("%s%d", i ? "," : "", v[i]);
    printf("]%s\n", last ? "" : ",");
}
static void floats(const char *name, const float *v, int n, int last) {
    printf("\"%s\":[", name);
    for (int i = 0; i < n; i++) { uint32_t u; memcpy(&u, &v[i], 4); printf("%s%u", i ? "," : "", u); }
    printf("]%s\n", last ? "" : ",");
}

static int mdct(int len, const char *input, const char *output) {
    AVTXContext *ctx;
    av_tx_fn fn;
    float scale = 1.0 / 32768.0;
    if (len < 128 || len > 2048 || av_tx_init(&ctx, &fn, AV_TX_FLOAT_MDCT, 1, len, &scale, AV_TX_FULL_IMDCT) < 0) return 20;
    FILE *in = fopen(input, "rb"), *out = fopen(output, "wb");
    if (!in || !out) return 21;
    float *src = av_malloc(4 * len), *dst = av_malloc(8 * len);
    while (fread(src, 4, len, in) == (size_t)len) {
        fn(ctx, dst, src, sizeof(float));
        if (fwrite(dst, 4, 2 * len, out) != (size_t)(2 * len)) return 22;
    }
    av_tx_uninit(&ctx);
    fclose(in);
    return fclose(out) ? 23 : 0;
}

int main(int argc, char **argv) {
    if (argc == 5 && !strcmp(argv[1], "mdct")) return mdct(atoi(argv[2]), argv[3], argv[4]);
    if (argc == 4 && !strcmp(argv[1], "exp10")) {
        for (int i = atoi(argv[2]); i <= atoi(argv[3]); i++) {
            double x = ff_exp10(i * 0.05);
            uint64_t u;
            memcpy(&u, &x, 8);
            printf("%d %llu\n", i, (unsigned long long)u);
        }
        return 0;
    }
    if (argc != 8 || strcmp(argv[1], "init")) return 2;
    int version = atoi(argv[2]);
    const AVCodec *codec = avcodec_find_decoder(version == 1 ? AV_CODEC_ID_WMAV1 : AV_CODEC_ID_WMAV2);
    if (!codec) return 3;
    AVCodecContext *avctx = avcodec_alloc_context3(codec);
    if (!avctx) return 4;
    avctx->sample_rate = atoi(argv[3]);
    av_channel_layout_default(&avctx->ch_layout, atoi(argv[4]));
    avctx->bit_rate = atoll(argv[5]);
    avctx->block_align = atoi(argv[6]);
    unsigned flags2 = (unsigned)strtoul(argv[7], NULL, 16);
    int size = version == 1 ? 4 : 6;
    avctx->extradata = av_mallocz(size + AV_INPUT_BUFFER_PADDING_SIZE);
    avctx->extradata_size = size;
    avctx->extradata[size - 2] = flags2 & 255;
    avctx->extradata[size - 1] = flags2 >> 8;
    int ret = avcodec_open2(avctx, codec, NULL);
    if (ret < 0) { printf("{\"error\":%d}\n", ret); return 0; }
    WMACodecContext *s = avctx->priv_data;
    printf("{\"version\":%d,\"frame_len_bits\":%d,\"nb_block_sizes\":%d,\"use_exp_vlc\":%d,\"use_bit_reservoir\":%d,\"use_variable_block_len\":%d,\"use_noise_coding\":%d,\"byte_offset_bits\":%d,\"coefs_start\":%d,\"delay\":%d,\n",
           s->version, s->frame_len_bits, s->nb_block_sizes, s->use_exp_vlc, s->use_bit_reservoir, s->use_variable_block_len, s->use_noise_coding, s->byte_offset_bits, s->coefs_start, avctx->delay);
    ints("exponent_sizes", s->exponent_sizes, BLOCK_NB_SIZES, 0);
    int bands[BLOCK_NB_SIZES * 25], high[BLOCK_NB_SIZES * HIGH_BAND_MAX_SIZE];
    for (int k = 0; k < BLOCK_NB_SIZES; k++) for (int i = 0; i < 25; i++) bands[k * 25 + i] = s->exponent_bands[k][i];
    for (int k = 0; k < BLOCK_NB_SIZES; k++) for (int i = 0; i < HIGH_BAND_MAX_SIZE; i++) high[k * HIGH_BAND_MAX_SIZE + i] = s->exponent_high_bands[k][i];
    ints("exponent_bands", bands, BLOCK_NB_SIZES * 25, 0);
    ints("high_band_start", s->high_band_start, BLOCK_NB_SIZES, 0);
    ints("coefs_end", s->coefs_end, BLOCK_NB_SIZES, 0);
    ints("exponent_high_sizes", s->exponent_high_sizes, BLOCK_NB_SIZES, 0);
    ints("exponent_high_bands", high, BLOCK_NB_SIZES * HIGH_BAND_MAX_SIZE, 0);
    int coef_table = (int)(s->coef_vlcs[0]->huffbits[0]); /* identifies the chosen pair with the first length */
    printf("\"coef_first_bits\":%d,\"coef_n\":[%d,%d],\n", coef_table, s->coef_vlcs[0]->n, s->coef_vlcs[1]->n);
    floats("noise_mult", &s->noise_mult, 1, 0);
    floats("noise_table", s->noise_table, s->use_noise_coding ? NOISE_TAB_SIZE : 0, 0);
    floats("lsp_cos_table", s->lsp_cos_table, s->use_exp_vlc ? 0 : s->frame_len, 0);
    floats("lsp_pow_e_table", s->lsp_pow_e_table, s->use_exp_vlc ? 0 : 256, 0);
    floats("lsp_pow_m_table1", s->lsp_pow_m_table1, s->use_exp_vlc ? 0 : 1 << LSP_POW_BITS, 0);
    floats("lsp_pow_m_table2", s->lsp_pow_m_table2, s->use_exp_vlc ? 0 : 1 << LSP_POW_BITS, 0);
    printf("\"windows\":[");
    for (int i = 0; i < s->nb_block_sizes; i++) {
        int n = 1 << (s->frame_len_bits - i);
        printf("%s[", i ? "," : "");
        for (int j = 0; j < n; j++) { uint32_t u; memcpy(&u, &s->windows[i][j], 4); printf("%s%u", j ? "," : "", u); }
        printf("]");
    }
    printf("]}\n");
    avcodec_free_context(&avctx);
    return 0;
}
