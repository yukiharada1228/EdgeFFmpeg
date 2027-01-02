import {expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {libcQsort} from '@edge-ffmpeg/containers';

// ff_subtitles_queue_finalize sorts with the libc qsort, which is not stable: events with equal pts and pos (every
// subviewer event has pos 0) come out in the order of the reference's Apple/FreeBSD qsort. The vectors were recorded by
// tests/fixtures/subtitles/libc/qsort-order.c on the darwin-arm64 reference host (same generator, same comparator): the
// port must leave every array in the same order after the same number of comparisons.
it('orders equal keys exactly like the reference libc qsort, with the same comparison count, on 400 recorded arrays', () => {
  const lines = readFileSync('tests/fixtures/subtitles/qsort-order.txt', 'latin1').trim().split('\n');
  expect(lines).toHaveLength(400);
  let seed = 12345;
  const next = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed >>> 16; };
  for (let t = 0; t < 400; t++) {
    const n = 1 + (t * 7) % 300, range = 1 + t % 9, mode = t % 4;
    const keys = Array.from({length: n}, (_, i) => {
      const random = next();
      return mode === 0 ? random % range : mode === 1 ? Math.floor(i / (1 + t % 3)) : mode === 2 ? Math.floor((n - i) / (1 + t % 3)) : i % range;
    });
    if (mode === 1) for (let k = 0; k < t % 5; k++) { const x = next() % n, y = next() % n; [keys[x], keys[y]] = [keys[y]!, keys[x]!]; }
    const items = keys.map((key, id) => ({key, id}));
    let comparisons = 0;
    libcQsort(items, (a, b) => { comparisons++; return a.key === b.key ? 0 : a.key > b.key ? 1 : -1; });
    expect(`${n} ${comparisons} ` + items.map(item => `${item.key}:${item.id}`).join(' '), `array ${t}`).toBe(lines[t]);
  }
});

it('sorts distinct keys like any correct sort (naive restatement)', () => {
  let seed = 99;
  for (let t = 0; t < 200; t++) {
    const values = Array.from({length: t * 3}, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % 1000; });
    const sorted = [...values];
    libcQsort(sorted, (a, b) => (a === b ? 0 : a > b ? 1 : -1));
    expect(sorted).toEqual([...values].sort((a, b) => a - b));
  }
});
