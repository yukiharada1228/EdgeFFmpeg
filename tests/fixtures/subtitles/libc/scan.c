#include <stdio.h>
#include <stdlib.h>
#include <string.h>
/* Reads lines "<format-index>\t<hex input>" and prints "<count>\t<values...>" using the host libc sscanf. */
static const char *formats[] = {
  "%d", "%u", "&H%8x", "%d:%02d:%02d.%02d",
  "%d:%d:%d%*1[,.]%d --> %d:%d:%d%*1[,.]%d%*[ ]X1:%d X2:%d Y1:%d Y2:%d",
  "%*d:%*d:%*d%*1[,.]%*d --> %*d:%*d:%*d%*1[,.]%d",
  "Dialogue: %*[^,],%d:%d:%d%*c%d,%d:%d:%d%*c%d,%n",
  "[%15[0-9A-Za-z+ ]]%c", "\\%1[nN]", "\\%1[bisu]%1[01\\}]%n", "\\c%1[\\}]%n", "\\c&H%X&%1[\\}]%n",
  "\\%1[1234]c%1[\\}]%n", "\\%1[1234]c&H%X&%1[\\}]%n", "\\alpha&H%2X&%1[\\}]%n", "\\fn%127[^\\}]%1[\\}]%n",
  "\\fs%u%1[\\}]%n", "\\a%2u%1[\\}]%n", "\\an%1u%1[\\}]%n", "\\move(%d,%d,%d,%d)%1[\\}]%n",
  "\\move(%d,%d,%d,%d,%d,%d)%1[\\}]%n", "\\pos(%d,%d)%1[\\}]%n", "%X", "%2X",
};
static const char *types[] = {
  "d", "u", "u", "dddd", "dddddddddddd", "d", "ddddddddn", "sc", "s", "ssn", "sn", "usn", "ssn", "susn", "usn", "ssn",
  "usn", "usn", "usn", "ddddsn", "ddddddsn", "ddsn", "u", "u",
};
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
    static char slots[12][256];
    memset(slots, 0xff, sizeof slots);
    int count = sscanf(input, formats[fi], slots[0], slots[1], slots[2], slots[3], slots[4], slots[5], slots[6], slots[7], slots[8], slots[9], slots[10], slots[11]);
    printf("%d", count);
    const char *t = types[fi];
    for (int i = 0; t[i]; i++) {
      if (t[i] == 'd' || t[i] == 'n') printf("\t%d", *(int *)slots[i]);
      else if (t[i] == 'u') printf("\t%u", *(unsigned *)slots[i]);
      else if (t[i] == 'c') printf("\t%02x", (unsigned char)slots[i][0]); else { printf("\t"); for (int k = 0; k < 255 && slots[i][k]; k++) printf("%02x", (unsigned char)slots[i][k]); }
    }
    printf("\n");
  }
  return 0;
}
