// Records the order the host libc qsort(3) leaves equal keys in, and how many comparisons it makes, for
// tests/unit/subtitles-legacy-qsort.test.ts: ff_subtitles_queue_finalize sorts the subtitle queue with qsort, which
// is not stable. 400 arrays of pointers to {key, id} (random keys with ties, nearly sorted, reversed and sawtooth runs of
// up to 300 elements) sorted by key only; one line per array: "n comparisons key:id ...".
// Build and run on the reference host: cc -O1 -o /tmp/qsort-order qsort-order.c && /tmp/qsort-order > ../qsort-order.txt
#include <stdio.h>
#include <stdlib.h>
typedef struct { long long key; int id; } E;
static long comparisons;
static int cmp(const void *a, const void *b) {
  const E *x = *(const E **)a, *y = *(const E **)b;
  comparisons++;
  return x->key == y->key ? 0 : x->key > y->key ? 1 : -1;
}
int main(void) {
  unsigned s = 12345;
  for (int t = 0; t < 400; t++) {
    int n = 1 + (t * 7) % 300, range = 1 + t % 9, mode = t % 4;
    E *e = malloc(n * sizeof(E));
    E **p = malloc(n * sizeof(E *));
    for (int i = 0; i < n; i++) {
      s = s * 1103515245 + 12345;
      e[i].key = mode == 0 ? (s >> 16) % range : mode == 1 ? i / (1 + t % 3) : mode == 2 ? (n - i) / (1 + t % 3) : i % range;
      e[i].id = i;
      p[i] = &e[i];
    }
    if (mode == 1)
      for (int k = 0; k < t % 5; k++) {
        s = s * 1103515245 + 12345;
        int x = (s >> 16) % n;
        s = s * 1103515245 + 12345;
        int y = (s >> 16) % n;
        long long tk = e[x].key; e[x].key = e[y].key; e[y].key = tk;
      }
    comparisons = 0;
    qsort(p, n, sizeof(*p), cmp);
    printf("%d %ld", n, comparisons);
    for (int i = 0; i < n; i++) printf(" %lld:%d", p[i]->key, p[i]->id);
    printf("\n");
    free(e);
    free(p);
  }
  return 0;
}
