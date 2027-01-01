// Records what af_atempo takes from libavutil's av_tx float RDFT and libm on the pinned darwin-arm64 reference: for each
// atempo window (a power of two, the complex sub-FFT length; the RDFT is twice as long) it writes into <outdir>
//   hann-<w>.f32       the Hann window as yae_reset computes it (libm cos, double, then float);
//   exp-fwd-<w>.f32    the forward RDFT's factor and twiddle table (AVTXContext.exp, 8 + w floats);
//   exp-inv-<w>.f32    the inverse RDFT's table;
//   map-fwd-<w>.i32    the forward sub-FFT's input permutation (AVTXContext.map, w ints);
//   map-inv-<w>.i32    the inverse sub-FFT's permutation;
//   tab-<w>.f32        ff_tx_tab_<w>_float (w/4 + 1 floats, once the transforms are initialised);
//   fwd-<w>.f32        RDFT outputs (w + 1 complex values) of 16 pseudo-random inputs, concatenated;
//   inv-<w>.f32        inverse RDFT outputs (2w floats) of 16 pseudo-random spectra, concatenated;
//   c-map-*, c-fwd-*, c-inv-*  the same with av_force_cpu_flags(0), as -cpuflags 0 runs: fft_float_c over fft<n>_ns_float_c.
// The inputs come from xorshift32 seeded with 0x9e3779b9 ^ w: input vector k < 8 uses scale 32768, the others 1.
// tests/unit/atempo-rdft.test.ts regenerates every input and compares the sha256 digests of these files, recorded in
// tests/fixtures/atempo/rdft-float.json. Build against the reference tree (its config.h selects the aarch64 NEON codelets):
//   R=.build/reference; clang -O2 -I$R -I$R/src tools/atempo-probe/rdft-float.c $R/libavutil/libavutil.a -o rdft-float
//   ./rdft-float <outdir> && (cd <outdir> && shasum -a 256 *)
// See docs/contributing/atempo.md.
#define TX_FLOAT
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libavutil/cpu.h"
#include "libavutil/tx.h"
#include "libavutil/tx_priv.h"
extern float ff_tx_tab_64_float[], ff_tx_tab_128_float[], ff_tx_tab_256_float[], ff_tx_tab_512_float[], ff_tx_tab_1024_float[],
    ff_tx_tab_2048_float[], ff_tx_tab_4096_float[], ff_tx_tab_8192_float[], ff_tx_tab_16384_float[];
static uint32_t state;
static uint32_t next(void) { state ^= state << 13; state ^= state >> 17; state ^= state << 5; return state; }
static float sample(double scale) { return (float)(((double)(next() >> 8) / 16777216.0 * 2.0 - 1.0) * scale); }
static void dump(const char *dir, const char *name, int w, const void *data, size_t bytes) {
  char path[1024];
  snprintf(path, sizeof path, "%s/%s-%d.%s", dir, name, w, strstr(name, "map") ? "i32" : "f32");
  FILE *f = fopen(path, "wb");
  if (!f || fwrite(data, 1, bytes, f) != bytes) { perror(path); exit(1); }
  fclose(f);
}
int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "usage: %s <outdir>\n", argv[0]); return 2; }
  const int windows[] = {64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384};
  float *const tabs[] = {ff_tx_tab_64_float, ff_tx_tab_128_float, ff_tx_tab_256_float, ff_tx_tab_512_float, ff_tx_tab_1024_float,
                         ff_tx_tab_2048_float, ff_tx_tab_4096_float, ff_tx_tab_8192_float, ff_tx_tab_16384_float};
  for (int profile = 0; profile < 2; profile++)
  for (int k = 0; k < 9; k++) {
    // profile 1 is -cpuflags 0: av_force_cpu_flags(0) before av_tx_init selects fft_float_c over fft<n>_ns_float_c.
    av_force_cpu_flags(profile ? 0 : -1);
    const char *p = profile ? "c-" : "";
    char name[64];
    const int w = windows[k];
    float scale = 1.f, iscale = 1.f;
    AVTXContext *fwd, *inv;
    av_tx_fn ffwd, finv;
    if (av_tx_init(&fwd, &ffwd, AV_TX_FLOAT_RDFT, 0, 2 * w, &scale, 0) < 0 ||
        av_tx_init(&inv, &finv, AV_TX_FLOAT_RDFT, 1, 2 * w, &iscale, 0) < 0) return 1;
    float *hann = malloc(w * sizeof(float));
    for (int i = 0; i < w; i++) {
      double t = (double)i / (double)(w - 1);
      double h = 0.5 * (1.0 - cos(2.0 * M_PI * t));
      hann[i] = (float)h;
    }
    if (!profile) {
      dump(argv[1], "hann", w, hann, w * sizeof(float));
      dump(argv[1], "exp-fwd", w, fwd->exp, (8 + w) * sizeof(float));
      dump(argv[1], "exp-inv", w, inv->exp, (8 + w) * sizeof(float));
    }
    // fft_sr_float_neon keeps its map in the sub-transform; fft_float_c reads the map of its own fft<n>_ns sub-transform.
    snprintf(name, sizeof name, "%smap-fwd", p);
    dump(argv[1], name, w, profile ? fwd->sub[0].sub[0].map : fwd->sub[0].map, w * sizeof(int));
    snprintf(name, sizeof name, "%smap-inv", p);
    dump(argv[1], name, w, profile ? inv->sub[0].sub[0].map : inv->sub[0].map, w * sizeof(int));
    if (!profile) dump(argv[1], "tab", w, tabs[k], (w / 4 + 1) * sizeof(float));
    float *in = av_malloc((2 * w + 2) * sizeof(float)), *out = av_malloc((2 * w + 2) * sizeof(float));
    float *fwd_all = malloc(16 * (2 * w + 2) * sizeof(float)), *inv_all = malloc(16 * 2 * w * sizeof(float));
    state = 0x9e3779b9u ^ (uint32_t)w;
    for (int v = 0; v < 16; v++) {
      for (int i = 0; i < 2 * w; i++) in[i] = sample(v < 8 ? 32768.0 : 1.0);
      ffwd(fwd, out, in, sizeof(float));
      memcpy(fwd_all + v * (2 * w + 2), out, (2 * w + 2) * sizeof(float));
    }
    for (int v = 0; v < 16; v++) {
      for (int i = 0; i < 2 * w + 2; i++) in[i] = sample(v < 8 ? 32768.0 : 1.0);
      finv(inv, out, in, sizeof(AVComplexFloat));
      memcpy(inv_all + v * 2 * w, out, 2 * w * sizeof(float));
    }
    snprintf(name, sizeof name, "%sfwd", p);
    dump(argv[1], name, w, fwd_all, 16 * (2 * w + 2) * sizeof(float));
    snprintf(name, sizeof name, "%sinv", p);
    dump(argv[1], name, w, inv_all, 16 * 2 * w * sizeof(float));
    av_tx_uninit(&fwd);
    av_tx_uninit(&inv);
  }
  return 0;
}
