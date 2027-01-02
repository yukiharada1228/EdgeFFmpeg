#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <inttypes.h>
/* FFmpeg's own scanf (libavutil/avsscanf.c), linked from the pinned reference libavutil.a. */
int av_sscanf(const char *string, const char *format, ...);
/*
 * Reads lines "<format-index>\t<hex input>" and prints "<count>\t<values...>" for the sscanf formats of the legacy text
 * subtitle ports (libavformat/subviewerdec.c, subviewer1dec.c, vplayerdec.c, realtextdec.c, jacosubdec.c, stldec.c,
 * pjsdec.c, mpsubdec.c, aqtitledec.c): the host libc sscanf, except the last format, which is av_sscanf as mpsubdec.c
 * parse_line calls it. Slots are prefilled with 0xff bytes; 64-bit integers print with PRId64.
 */
static const char *formats[] = {
  "%*u:%*u:%*u.%*u,%*u:%*u:%*u.%*u%c", "%u:%u:%u.%n%u%n,%u:%u:%u.%n%u%n", "[%d:%d:%d]", "%d",
  "%*3d:%*2d:%*2d.%*2d%c", "%*3d:%*2d:%*2d%c", "%d:%d:%d.%d%c%n", "%d:%d:%d%c%n",
  "%u:%u:%u.%u", "%u:%u:%u", "%u:%u.%u", "%u:%u", "%u.%u",
  "%*u:%*u:%*u.%*u %*u:%*u:%*u.%*u %c", "@%u @%u %c", "%u:%u:%u.%u %u:%u:%u.%u %n", "@%u @%u %n", "%d%*1[.:]%d%*1[.:]%d%*1[.:]%d",
  "%*d:%*d:%*d:%*d , %*d:%*d:%*d:%*d , %c", "%2d:%2d:%2d:%2d , %2d:%2d:%2d:%2d , %n",
  "%" SCNd64 ",%" SCNd64 ",%c", "%" SCNd64 ",%" SCNd64, "FORMAT=%d", "-->> %d", "-->> %" SCNd64,
  "%lld%n.%lld%n",
};
static const char *types[] = {
  "c", "ddndndddndn", "ddd", "d", "c", "c", "ddddcn", "dddcn", "dddd", "ddd", "ddd", "dd", "dd",
  "c", "ddc", "uuuuuuuun", "ddn", "dddd", "c", "ddddddddn", "LLc", "LL", "d", "d", "L", "LnLn",
};
int main(void) {
  char line[8192];
  const int last = (int)(sizeof formats / sizeof *formats) - 1;
  while (fgets(line, sizeof line, stdin)) {
    int fi = atoi(line);
    char *hex = strchr(line, '\t');
    if (!hex) continue;
    hex++;
    char input[4096] = {0};
    size_t n = 0;
    while (hex[0] && hex[1] && hex[0] != '\n') { unsigned v; sscanf(hex, "%2x", &v); input[n++] = (char)v; hex += 2; }
    input[n] = 0;
    static char slots[12][256];
    memset(slots, 0xff, sizeof slots);
    int count = fi == last ? av_sscanf(input, formats[fi], slots[0], slots[1], slots[2], slots[3])
                           : sscanf(input, formats[fi], slots[0], slots[1], slots[2], slots[3], slots[4], slots[5], slots[6], slots[7], slots[8], slots[9], slots[10], slots[11]);
    printf("%d", count);
    const char *t = types[fi];
    for (int i = 0; t[i]; i++) {
      if (t[i] == 'd' || t[i] == 'n') printf("\t%d", *(int *)slots[i]);
      else if (t[i] == 'u') printf("\t%u", *(unsigned *)slots[i]);
      else if (t[i] == 'L') printf("\t%" PRId64, *(int64_t *)slots[i]);
      else if (t[i] == 'c') printf("\t%02x", (unsigned char)slots[i][0]);
    }
    printf("\n");
  }
  return 0;
}
