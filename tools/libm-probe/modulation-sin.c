// Maximum error of the platform sin() at the exact arguments the modulation filters pass to it
// (libavfilter/generate_wave_table.c WAVE_SIN tables and af_tremolo.c config_input), against MPFR.
// clang -O2 -I/opt/homebrew/include tools/libm-probe/modulation-sin.c -L/opt/homebrew/lib -lmpfr -lgmp
// See docs/contributing/modulation.md.
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <mpfr.h>
static double maxe = 0, worst = 0;
static long count = 0;
static mpfr_t x, y, d;
static void check(double v) {
  double a = sin(v);
  count++;
  if (a == 0) return;
  mpfr_set_d(x, v, MPFR_RNDN);
  mpfr_sin(y, x, MPFR_RNDN);
  int e;
  frexp(a, &e);
  double ulp = ldexp(1.0, e - 53);
  mpfr_set_d(d, a, MPFR_RNDN);
  mpfr_sub(d, d, y, MPFR_RNDN);
  double err = fabs(mpfr_get_d(d, MPFR_RNDN)) / ulp;
  if (err > maxe) { maxe = err; worst = v; }
}
static void report(const char *name) {
  printf("%-8s n=%ld maxerr=%.6f ulp at %a\n", name, count, maxe, worst);
  fflush(stdout);
  maxe = 0; worst = 0; count = 0;
}
int main(void) {
  mpfr_init2(x, 53); mpfr_init2(y, 256); mpfr_init2(d, 256);
  // Wave tables: sin((double)point / table_size * 2 * M_PI), compiled as ((point / size) + (point / size)) * M_PI.
  const unsigned sizes[] = {1, 2, 3, 7, 40, 160, 221, 240, 1600, 8820, 9600, 16000, 44100, 48000, 88200, 96000, 441000, 480000};
  for (unsigned k = 0; k < sizeof sizes / sizeof sizes[0]; k++)
    for (unsigned p = 0; p < sizes[k]; p++) {
      volatile double q = (double)p / sizes[k];
      q = q + q;
      check(q * 3.141592653589793);
    }
  report("wave");
  // tremolo: sin(2 * M_PI * fmod(freq * i / sample_rate + 0.25, 1.0)), fmod compiled as x - trunc(x).
  const double freqs[] = {0.1, 0.5, 1, 2, 5, 7.3, 10, 20, 100, 440, 1000, 20000};
  const int rates[] = {8000, 22050, 44100, 48000, 96000};
  for (unsigned a = 0; a < sizeof freqs / sizeof freqs[0]; a++)
    for (unsigned b = 0; b < sizeof rates / sizeof rates[0]; b++) {
      long size = lrint(rates[b] / freqs[a] + 0.5);
      for (long i = 0; i < size; i++) {
        volatile double env = freqs[a] * i / rates[b];
        env = env + 0.25;
        env = env - trunc(env);
        check(env * 6.283185307179586);
      }
    }
  report("tremolo");
  // Uniform arguments over [pi, 2pi), the half period libm-error.c's sin domain [-0.8, pi] does not cover.
  unsigned long long state = 0x9E3779B97F4A7C15ULL;
  for (long i = 0; i < 5000000; i++) {
    state ^= state << 13; state ^= state >> 7; state ^= state << 17;
    check(3.141592653589793 + 3.141592653589793 * ((state >> 11) * (1.0 / 9007199254740992.0)));
  }
  report("pi-2pi");
  return 0;
}
