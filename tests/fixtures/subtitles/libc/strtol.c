#include <stdio.h>
#include <stdlib.h>
#include <string.h>
/* Reads hex-encoded inputs, prints "<strtol value>\t<end offset>\t<atoi>\t<strtoul16 value>\t<end16>". */
int main(void) {
  char line[4096];
  while (fgets(line, sizeof line, stdin)) {
    char input[2048] = {0}; size_t n = 0;
    for (char *h = line; h[0] && h[1] && h[0] != '\n'; h += 2) { unsigned v; sscanf(h, "%2x", &v); input[n++] = (char)v; }
    char *end; long v = strtol(input, &end, 10);
    char *end16; unsigned long u = strtoul(input, &end16, 16);
    printf("%ld\t%ld\t%d\t%lu\t%ld\n", v, (long)(end - input), atoi(input), u, (long)(end16 - input));
  }
  return 0;
}
