// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavutil/dict.c (av_dict_get, av_dict_set) and
// libavformat/metadata.c (ff_metadata_conv); see NOTICE-FFPROBE.
//
// Keys and values are byte strings: every UTF-16 code unit holds one byte
// (0-255), exactly the C char sequence the reference stores.

export const AV_DICT_MATCH_CASE = 1;
export const AV_DICT_IGNORE_SUFFIX = 2;
export const AV_DICT_DONT_OVERWRITE = 16;
export const AV_DICT_APPEND = 32;
export const AV_DICT_MULTIKEY = 64;
export const AV_DICT_DEDUP = 128;

export interface DictEntry { key: string; value: string }
export interface MetadataConv { readonly native: string; readonly generic: string }

const upper = (code: number): number => code >= 0x61 && code <= 0x7a ? code - 0x20 : code;

/** av_strcasecmp over byte strings (ASCII-only case folding, as av_toupper). */
export function strcasecmp(a: string, b: string): number {
  for (let i = 0; ; i++) {
    const x = i < a.length ? upper(a.charCodeAt(i)) : 0, y = i < b.length ? upper(b.charCodeAt(i)) : 0;
    if (x !== y || x === 0) return x - y;
  }
}

/** AVDictionary: an ordered entry array with the reference's swap-with-last replacement. */
export class Dict {
  readonly entries: DictEntry[] = [];
  get count(): number { return this.entries.length; }

  /** av_dict_get starting after `previous` (an index, -1 for the start). Returns the index or -1. */
  find(key: string, previous = -1, flags = 0): number {
    for (let i = previous + 1; i < this.entries.length; i++) {
      const candidate = this.entries[i]!.key;
      let j = 0;
      if (flags & AV_DICT_MATCH_CASE) { while (j < key.length && j < candidate.length && candidate.charCodeAt(j) === key.charCodeAt(j)) j++; }
      else { while (j < key.length && j < candidate.length && upper(candidate.charCodeAt(j)) === upper(key.charCodeAt(j))) j++; }
      if (j < key.length) continue;
      if (j < candidate.length && !(flags & AV_DICT_IGNORE_SUFFIX)) continue;
      return i;
    }
    return -1;
  }

  get(key: string, flags = 0): string | null {
    const index = this.find(key, -1, flags);
    return index < 0 ? null : this.entries[index]!.value;
  }

  /** av_dict_set; a null value deletes the first match (swapping the last entry into its slot). */
  set(key: string, value: string | null, flags = 0): void {
    let index = -1;
    if (!(flags & AV_DICT_MULTIKEY)) index = this.find(key, -1, flags);
    else if (flags & AV_DICT_DEDUP) {
      for (let at = this.find(key, -1, flags); at >= 0; at = this.find(key, at, flags))
        if (value !== null && this.entries[at]!.value === value) return;
    }
    let copy = value;
    if (index >= 0) {
      if (flags & AV_DICT_DONT_OVERWRITE) return;
      if (copy !== null && flags & AV_DICT_APPEND) copy = this.entries[index]!.value + copy;
      const last = this.entries.pop()!;
      if (index < this.entries.length) this.entries[index] = last;
    }
    if (copy !== null) this.entries.push({ key, value: copy });
  }

  clone(): Dict {
    const copy = new Dict();
    for (const entry of this.entries) copy.entries.push({ ...entry });
    return copy;
  }
}

/** ff_metadata_conv(pm, NULL, s_conv): rebuilds the dictionary in order with MULTIKEY|DEDUP. */
export function metadataConv(source: Dict, sConv: readonly MetadataConv[]): Dict {
  const destination = new Dict();
  for (const entry of source.entries) {
    let key = entry.key;
    for (const conv of sConv) if (strcasecmp(key, conv.native) === 0) { key = conv.generic; break; }
    destination.set(key, entry.value, AV_DICT_MULTIKEY | AV_DICT_DEDUP);
  }
  return destination;
}
