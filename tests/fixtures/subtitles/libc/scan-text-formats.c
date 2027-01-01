#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <inttypes.h>
/* FFmpeg's own scanf (libavutil/avsscanf.c), linked from the pinned reference libavutil.a. */
int av_sscanf(const char *string, const char *format, ...);
/*
 * Reads lines "<format-index>\t<hex input>" and prints "<count>\t<values...>" for the sscanf formats of the MicroDVD,
 * MPL2 and LRC ports: the host libc sscanf, except the last format, which is av_sscanf as lrcdec.c read_ts calls it.
 * Slots are prefilled with 0xff bytes; doubles print with %.17g, 64-bit integers with PRId64/PRIu64.
 */
static const char *formats[] = {
  "{%*d}{}%c", "{%*d}{%*d}%c", "{DEFAULT}{}%c", "{%d}{}%6lf", "{%d}{%*d}%6lf", "{%d}{%c", "{%d}{%d}",
  "[%" SCNd64 "][%" SCNd64 "]%c", "[%" SCNd64 "][]%c", "[%" SCNd64 "][]%c%n", "[%" SCNd64 "][%" SCNd64 "]%c%n",
  "%" SCNd64 ":%" SCNu64 ".%" SCNu64 "]", "%" SCNd64, "%2[[-]%" SCNu32 ":%lf]",
};
static const char *types[] = { "c", "c", "c", "df", "df", "dc", "dd", "LLc", "Lc", "Lcn", "LLcn", "LUU", "L", "suf" };
int main(void) {
  char line[8192];
  while (fgets(line, sizeof line, stdin)) {
    int fi = atoi(line);
    char *hex = strchr(line, '\t');
    if (!hex) continue;
    hex++;
    char input[4096] = {0};
    size_t n = 0;
    while (hex[0] && hex[1] && hex[0] != '\n') { unsigned v; sscanf(hex, "%2x", &v); input[n++] = (char)v; hex += 2; }
    input[n] = 0;
    static char slots[6][256];
    memset(slots, 0xff, sizeof slots);
    int count = fi == 13 ? av_sscanf(input, formats[fi], slots[0], slots[1], slots[2])
                         : sscanf(input, formats[fi], slots[0], slots[1], slots[2], slots[3], slots[4], slots[5]);
    printf("%d", count);
    const char *t = types[fi];
    for (int i = 0; t[i]; i++) {
      if (t[i] == 'd' || t[i] == 'n') printf("\t%d", *(int *)slots[i]);
      else if (t[i] == 'u') printf("\t%u", *(unsigned *)slots[i]);
      else if (t[i] == 'L') printf("\t%" PRId64, *(int64_t *)slots[i]);
      else if (t[i] == 'U') printf("\t%" PRIu64, *(uint64_t *)slots[i]);
      else if (t[i] == 'f') printf("\t%.17g", *(double *)slots[i]);
      else if (t[i] == 'c') printf("\t%02x", (unsigned char)slots[i][0]);
      else { printf("\t"); for (int k = 0; k < 255 && slots[i][k]; k++) printf("%02x", (unsigned char)slots[i][k]); }
    }
    printf("\n");
  }
  return 0;
}
