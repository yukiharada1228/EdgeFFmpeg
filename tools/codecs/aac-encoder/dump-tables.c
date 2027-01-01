// Dump the AAC encoder and MDCT tables computed by the pinned reference libavcodec/libavutil
// (their init code uses libm, so the values are captured rather than recomputed) as JSON.
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include "libavcodec/aactab.h"
#include "libavcodec/aacenctab.h"
#include "libavcodec/sinewin.h"
#define TX_FLOAT
#include "libavutil/tx_priv.h"

extern float ff_tx_tab_32_float[], ff_tx_tab_64_float[], ff_tx_tab_128_float[], ff_tx_tab_256_float[], ff_tx_tab_512_float[];

extern const int ff_mpeg4audio_sample_rates[16];

static void fl(const char *name, const float *v, int n, int last) {
  printf("\"%s\":[", name);
  for (int i = 0; i < n; i++) { uint32_t u; memcpy(&u, &v[i], 4); printf("%s%u", i ? "," : "", u); }
  printf("]%s\n", last ? "" : ",");
}
static void u8(const char *name, const uint8_t *v, int n) {
  printf("\"%s\":[", name);
  for (int i = 0; i < n; i++) printf("%s%u", i ? "," : "", v[i]);
  printf("],\n");
}
static void u16(const char *name, const uint16_t *v, int n) {
  printf("\"%s\":[", name);
  for (int i = 0; i < n; i++) printf("%s%u", i ? "," : "", v[i]);
  printf("],\n");
}
int main(void) {
  ff_aac_float_common_init();
  ff_init_ff_sine_windows(10);
  ff_init_ff_sine_windows(7);
  printf("{\n");
  u8("num_swb_1024", ff_aac_num_swb_1024, 13);
  u8("num_swb_128", ff_aac_num_swb_128, 13);
  u8("tns_max_bands_1024", ff_tns_max_bands_1024, 13);
  u8("tns_max_bands_128", ff_tns_max_bands_128, 13);
  for (int r = 0; r < 13; r++) {
    char n[64];
    sprintf(n, "swb_offset_1024_%d", r); u16(n, ff_swb_offset_1024[r], ff_aac_num_swb_1024[r] + 1);
    sprintf(n, "swb_offset_128_%d", r); u16(n, ff_swb_offset_128[r], ff_aac_num_swb_128[r] + 1);
    sprintf(n, "swb_size_1024_%d", r); u8(n, ff_aac_swb_size_1024[r], ff_aac_num_swb_1024[r]);
    sprintf(n, "swb_size_128_%d", r); u8(n, ff_aac_swb_size_128[r], ff_aac_num_swb_128[r]);
  }
  printf("\"scalefactor_code\":[");
  for (int i = 0; i < 121; i++) printf("%s%u", i ? "," : "", ff_aac_scalefactor_code[i]);
  printf("],\n");
  u8("scalefactor_bits", ff_aac_scalefactor_bits, 121);
  u16("spectral_sizes", ff_aac_spectral_sizes, 11);
  for (int c = 0; c < 11; c++) {
    char n[64];
    int dim = c < 4 ? 4 : 2;
    sprintf(n, "spectral_codes_%d", c); u16(n, ff_aac_spectral_codes[c], ff_aac_spectral_sizes[c]);
    sprintf(n, "spectral_bits_%d", c); u8(n, ff_aac_spectral_bits[c], ff_aac_spectral_sizes[c]);
    sprintf(n, "codebook_vectors_%d", c); fl(n, ff_aac_codebook_vectors[c], ff_aac_spectral_sizes[c] * dim, 0);
  }
  fl("tns_tmp2_map_0", ff_tns_tmp2_map[0], 8, 0);
  fl("tns_tmp2_map_1", ff_tns_tmp2_map[1], 16, 0);
  fl("pow2sf", ff_aac_pow2sf_tab, 428, 0);
  fl("pow34sf", ff_aac_pow34sf_tab, 428, 0);
  fl("kbd_long_1024", ff_aac_kbd_long_1024, 1024, 0);
  fl("kbd_short_128", ff_aac_kbd_short_128, 128, 0);
  fl("sine_1024", ff_sine_1024, 1024, 0);
  fl("sine_128", ff_sine_128, 128, 0);
  const int lens[2] = {1024, 128};
  for (int l = 0; l < 2; l++) {
    AVTXContext *s; av_tx_fn fn; float scale = 32768.0f; char n[64];
    if (av_tx_init(&s, &fn, AV_TX_FLOAT_MDCT, 0, lens[l], &scale, 0) < 0) return 1;
    if (strcmp(s->cd_self->name, "mdct_fwd_float_c") || strcmp(s->cd[0]->name, "fft_sr_ns_float_neon")) {
      fprintf(stderr, "unexpected tx codelets %s/%s\n", s->cd_self->name, s->cd[0]->name); return 1;
    }
    sprintf(n, "mdct_exp_%d", lens[l]); fl(n, (const float *)s->exp, lens[l], 0);
    printf("\"mdct_map_%d\":[", lens[l]);
    for (int i = 0; i < lens[l] / 2; i++) printf("%s%d", i ? "," : "", s->map[i]);
    printf("],\n");
    av_tx_uninit(&s);
  }
  fl("tab_32", ff_tx_tab_32_float, 9, 0);
  fl("tab_64", ff_tx_tab_64_float, 17, 0);
  fl("tab_128", ff_tx_tab_128_float, 33, 0);
  fl("tab_256", ff_tx_tab_256_float, 65, 0);
  fl("tab_512", ff_tx_tab_512_float, 129, 1);
  printf("}\n");
  return 0;
}
