// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/ffprobe.c (the SectionID enum and sections
// table, EntrySelection, is_key_selected_callback, mark_section_show_entries,
// match_section, opt_show_entries, check_section_show_entries and the SET_DO_SHOW
// list of main) and libavutil/avstring.c (av_get_token); see NOTICE-FFPROBE.
import { Dict } from './dict.js';
import { getToken, SECTION_FLAG_HAS_TYPE, SECTION_FLAG_HAS_VARIABLE_FIELDS, SECTION_FLAG_IS_ARRAY, SECTION_FLAG_IS_WRAPPER, SECTION_FLAG_NUMBERING_BY_TYPE } from './textformat.js';
import type { Section } from './textformat.js';

/** The SectionID enum, in the reference's declaration order. */
const SECTION_IDS = [
  'CHAPTER', 'CHAPTER_TAGS', 'CHAPTERS', 'ERROR', 'FORMAT', 'FORMAT_TAGS', 'FRAME', 'FRAMES', 'FRAME_TAGS', 'FRAME_SIDE_DATA_LIST', 'FRAME_SIDE_DATA',
  'FRAME_SIDE_DATA_TIMECODE_LIST', 'FRAME_SIDE_DATA_TIMECODE', 'FRAME_SIDE_DATA_COMPONENT_LIST', 'FRAME_SIDE_DATA_COMPONENT', 'FRAME_SIDE_DATA_PIECE_LIST',
  'FRAME_SIDE_DATA_PIECE', 'FRAME_LOG', 'FRAME_LOGS', 'LIBRARY_VERSION', 'LIBRARY_VERSIONS', 'PACKET', 'PACKET_TAGS', 'PACKETS', 'PACKETS_AND_FRAMES',
  'PACKET_SIDE_DATA_LIST', 'PACKET_SIDE_DATA', 'PIXEL_FORMAT', 'PIXEL_FORMAT_FLAGS', 'PIXEL_FORMAT_COMPONENT', 'PIXEL_FORMAT_COMPONENTS', 'PIXEL_FORMATS',
  'PROGRAM_STREAM_DISPOSITION', 'PROGRAM_STREAM_TAGS', 'PROGRAM', 'PROGRAM_STREAMS', 'PROGRAM_STREAM', 'PROGRAM_TAGS', 'PROGRAM_VERSION', 'PROGRAMS',
  'STREAM_GROUP_STREAM_DISPOSITION', 'STREAM_GROUP_STREAM_TAGS', 'STREAM_GROUP', 'STREAM_GROUP_COMPONENTS', 'STREAM_GROUP_COMPONENT', 'STREAM_GROUP_SUBCOMPONENTS',
  'STREAM_GROUP_SUBCOMPONENT', 'STREAM_GROUP_PIECES', 'STREAM_GROUP_PIECE', 'STREAM_GROUP_SUBPIECES', 'STREAM_GROUP_SUBPIECE', 'STREAM_GROUP_BLOCKS',
  'STREAM_GROUP_BLOCK', 'STREAM_GROUP_SIDE_DATA_LIST', 'STREAM_GROUP_SIDE_DATA', 'STREAM_GROUP_STREAMS', 'STREAM_GROUP_STREAM', 'STREAM_GROUP_DISPOSITION',
  'STREAM_GROUP_TAGS', 'STREAM_GROUPS', 'ROOT', 'STREAM', 'STREAM_DISPOSITION', 'STREAMS', 'STREAM_TAGS', 'STREAM_SIDE_DATA_LIST', 'STREAM_SIDE_DATA', 'SUBTITLE',
] as const;
export type SectionKey = typeof SECTION_IDS[number];

export interface TableSection extends Section { readonly key: SectionKey; readonly children: readonly SectionKey[] }

const A = SECTION_FLAG_IS_ARRAY, V = SECTION_FLAG_HAS_VARIABLE_FIELDS, T = SECTION_FLAG_HAS_TYPE;
type Row = readonly [name: string, flags: number, children: readonly SectionKey[], extra?: { readonly elementName?: string; readonly uniqueName?: string }];
const tag = (uniqueName: string): { elementName: string; uniqueName: string } => ({ elementName: 'tag', uniqueName });

/** The sections[] table (names, flags, children, element and unique names). */
const rows: Readonly<Record<SectionKey, Row>> = {
  CHAPTERS: ['chapters', A, ['CHAPTER']],
  CHAPTER: ['chapter', 0, ['CHAPTER_TAGS']],
  CHAPTER_TAGS: ['tags', V, [], tag('chapter_tags')],
  ERROR: ['error', 0, []],
  FORMAT: ['format', 0, ['FORMAT_TAGS']],
  FORMAT_TAGS: ['tags', V, [], tag('format_tags')],
  FRAMES: ['frames', A, ['FRAME', 'SUBTITLE']],
  FRAME: ['frame', 0, ['FRAME_TAGS', 'FRAME_SIDE_DATA_LIST', 'FRAME_LOGS']],
  FRAME_TAGS: ['tags', V, [], tag('frame_tags')],
  FRAME_SIDE_DATA_LIST: ['side_data_list', A, ['FRAME_SIDE_DATA'], { elementName: 'side_data', uniqueName: 'frame_side_data_list' }],
  FRAME_SIDE_DATA: ['side_data', V | T, ['FRAME_SIDE_DATA_TIMECODE_LIST', 'FRAME_SIDE_DATA_COMPONENT_LIST'], { uniqueName: 'frame_side_data', elementName: 'side_datum' }],
  FRAME_SIDE_DATA_TIMECODE_LIST: ['timecodes', A, ['FRAME_SIDE_DATA_TIMECODE']],
  FRAME_SIDE_DATA_TIMECODE: ['timecode', 0, []],
  FRAME_SIDE_DATA_COMPONENT_LIST: ['components', A, ['FRAME_SIDE_DATA_COMPONENT'], { elementName: 'component', uniqueName: 'frame_side_data_components' }],
  FRAME_SIDE_DATA_COMPONENT: ['component', V | T, ['FRAME_SIDE_DATA_PIECE_LIST'], { uniqueName: 'frame_side_data_component', elementName: 'component_entry' }],
  FRAME_SIDE_DATA_PIECE_LIST: ['pieces', A, ['FRAME_SIDE_DATA_PIECE'], { elementName: 'piece', uniqueName: 'frame_side_data_pieces' }],
  FRAME_SIDE_DATA_PIECE: ['piece', V | T, [], { elementName: 'piece_entry', uniqueName: 'frame_side_data_piece' }],
  FRAME_LOGS: ['logs', A, ['FRAME_LOG']],
  FRAME_LOG: ['log', 0, []],
  LIBRARY_VERSIONS: ['library_versions', A, ['LIBRARY_VERSION']],
  LIBRARY_VERSION: ['library_version', 0, []],
  PACKETS: ['packets', A, ['PACKET']],
  PACKETS_AND_FRAMES: ['packets_and_frames', A | SECTION_FLAG_NUMBERING_BY_TYPE, ['PACKET']],
  PACKET: ['packet', 0, ['PACKET_TAGS', 'PACKET_SIDE_DATA_LIST']],
  PACKET_TAGS: ['tags', V, [], tag('packet_tags')],
  PACKET_SIDE_DATA_LIST: ['side_data_list', A, ['PACKET_SIDE_DATA'], { elementName: 'side_data', uniqueName: 'packet_side_data_list' }],
  PACKET_SIDE_DATA: ['side_data', V | T, [], { uniqueName: 'packet_side_data', elementName: 'side_datum' }],
  PIXEL_FORMATS: ['pixel_formats', A, ['PIXEL_FORMAT']],
  PIXEL_FORMAT: ['pixel_format', 0, ['PIXEL_FORMAT_FLAGS', 'PIXEL_FORMAT_COMPONENTS']],
  PIXEL_FORMAT_FLAGS: ['flags', 0, [], { uniqueName: 'pixel_format_flags' }],
  PIXEL_FORMAT_COMPONENTS: ['components', A, ['PIXEL_FORMAT_COMPONENT'], { uniqueName: 'pixel_format_components' }],
  PIXEL_FORMAT_COMPONENT: ['component', 0, []],
  PROGRAM_STREAM_DISPOSITION: ['disposition', 0, [], { uniqueName: 'program_stream_disposition' }],
  PROGRAM_STREAM_TAGS: ['tags', V, [], tag('program_stream_tags')],
  PROGRAM: ['program', 0, ['PROGRAM_TAGS', 'PROGRAM_STREAMS']],
  PROGRAM_STREAMS: ['streams', A, ['PROGRAM_STREAM'], { uniqueName: 'program_streams' }],
  PROGRAM_STREAM: ['stream', 0, ['PROGRAM_STREAM_DISPOSITION', 'PROGRAM_STREAM_TAGS'], { uniqueName: 'program_stream' }],
  PROGRAM_TAGS: ['tags', V, [], tag('program_tags')],
  PROGRAM_VERSION: ['program_version', 0, []],
  PROGRAMS: ['programs', A, ['PROGRAM']],
  STREAM_GROUP_STREAM_DISPOSITION: ['disposition', 0, [], { uniqueName: 'stream_group_stream_disposition' }],
  STREAM_GROUP_STREAM_TAGS: ['tags', V, [], tag('stream_group_stream_tags')],
  STREAM_GROUP: ['stream_group', 0, ['STREAM_GROUP_TAGS', 'STREAM_GROUP_DISPOSITION', 'STREAM_GROUP_COMPONENTS', 'STREAM_GROUP_STREAMS']],
  STREAM_GROUP_COMPONENTS: ['components', A, ['STREAM_GROUP_COMPONENT'], { elementName: 'component', uniqueName: 'stream_group_components' }],
  STREAM_GROUP_COMPONENT: ['component', V | T, ['STREAM_GROUP_SIDE_DATA_LIST', 'STREAM_GROUP_SUBCOMPONENTS'], { uniqueName: 'stream_group_component', elementName: 'component_entry' }],
  STREAM_GROUP_SUBCOMPONENTS: ['subcomponents', A, ['STREAM_GROUP_SUBCOMPONENT'], { elementName: 'component' }],
  STREAM_GROUP_SUBCOMPONENT: ['subcomponent', V | T, ['STREAM_GROUP_PIECES'], { elementName: 'subcomponent_entry' }],
  STREAM_GROUP_PIECES: ['pieces', A, ['STREAM_GROUP_PIECE'], { elementName: 'piece', uniqueName: 'stream_group_pieces' }],
  STREAM_GROUP_PIECE: ['piece', V | T, ['STREAM_GROUP_SUBPIECES'], { uniqueName: 'stream_group_piece', elementName: 'piece_entry' }],
  STREAM_GROUP_SUBPIECES: ['subpieces', A, ['STREAM_GROUP_SUBPIECE'], { elementName: 'subpiece' }],
  STREAM_GROUP_SUBPIECE: ['subpiece', V | T, ['STREAM_GROUP_BLOCKS'], { elementName: 'subpiece_entry' }],
  STREAM_GROUP_BLOCKS: ['blocks', A, ['STREAM_GROUP_BLOCK'], { elementName: 'block' }],
  STREAM_GROUP_BLOCK: ['block', V | T, [], { elementName: 'block_entry' }],
  STREAM_GROUP_SIDE_DATA_LIST: ['side_data_list', A, ['STREAM_GROUP_SIDE_DATA'], { elementName: 'side_data', uniqueName: 'stream_group_side_data_list' }],
  STREAM_GROUP_SIDE_DATA: ['side_data', T | V, [], { uniqueName: 'stream_group_side_data', elementName: 'side_datum' }],
  STREAM_GROUP_STREAMS: ['streams', A, ['STREAM_GROUP_STREAM'], { uniqueName: 'stream_group_streams' }],
  STREAM_GROUP_STREAM: ['stream', 0, ['STREAM_GROUP_STREAM_DISPOSITION', 'STREAM_GROUP_STREAM_TAGS'], { uniqueName: 'stream_group_stream' }],
  STREAM_GROUP_DISPOSITION: ['disposition', 0, [], { uniqueName: 'stream_group_disposition' }],
  STREAM_GROUP_TAGS: ['tags', V, [], tag('stream_group_tags')],
  STREAM_GROUPS: ['stream_groups', A, ['STREAM_GROUP']],
  ROOT: ['root', SECTION_FLAG_IS_WRAPPER, ['CHAPTERS', 'FORMAT', 'FRAMES', 'PROGRAMS', 'STREAM_GROUPS', 'STREAMS', 'PACKETS', 'ERROR', 'PROGRAM_VERSION', 'LIBRARY_VERSIONS', 'PIXEL_FORMATS']],
  STREAMS: ['streams', A, ['STREAM']],
  STREAM: ['stream', 0, ['STREAM_DISPOSITION', 'STREAM_TAGS', 'STREAM_SIDE_DATA_LIST']],
  STREAM_DISPOSITION: ['disposition', 0, [], { uniqueName: 'stream_disposition' }],
  STREAM_TAGS: ['tags', V, [], tag('stream_tags')],
  STREAM_SIDE_DATA_LIST: ['side_data_list', A, ['STREAM_SIDE_DATA'], { elementName: 'side_data', uniqueName: 'stream_side_data_list' }],
  STREAM_SIDE_DATA: ['side_data', T | V, [], { uniqueName: 'stream_side_data', elementName: 'side_datum' }],
  SUBTITLE: ['subtitle', 0, []],
};

/** Every section by SectionID name; `table` keeps the enum (array) order used by match_section. */
export const sectionTable: readonly TableSection[] = Object.freeze(SECTION_IDS.map((key, id) => {
  const [name, flags, children, extra] = rows[key];
  return Object.freeze({ key, id, name, flags, children, ...(extra?.elementName ? { elementName: extra.elementName } : {}), ...(extra?.uniqueName ? { uniqueName: extra.uniqueName } : {}) });
}));
export const section = (key: SectionKey): TableSection => sectionTable[SECTION_IDS.indexOf(key)]!;

interface EntrySelection { showAllEntries: boolean; entriesToShow: Dict | null }

/** selected_entries[]: which keys of each section print (is_key_selected_callback). */
export class EntrySelections {
  readonly #selections: EntrySelection[] = sectionTable.map(() => ({ showAllEntries: false, entriesToShow: null }));

  /** mark_section_show_entries. */
  mark(key: SectionKey, showAllEntries: boolean, entries: Dict | null): void {
    const target = section(key), selection = this.#selections[target.id]!;
    selection.showAllEntries = showAllEntries;
    if (showAllEntries) { for (const child of target.children) this.mark(child, showAllEntries, entries); }
    else if (entries) {
      // av_dict_copy(&selection->entries_to_show, entries, 0): an empty source leaves the destination untouched (possibly NULL).
      selection.entriesToShow ??= new Dict();
      for (const entry of entries.entries) selection.entriesToShow.set(entry.key, entry.value);
    }
  }

  /** match_section: every section whose name or unique name equals `name`; returns the match count. */
  match(name: string, showAllEntries: boolean, entries: Dict | null): number {
    let count = 0;
    for (const candidate of sectionTable) {
      if (name === candidate.name || (candidate.uniqueName !== undefined && name === candidate.uniqueName)) { count++; this.mark(candidate.key, showAllEntries, entries); }
    }
    return count;
  }

  /** check_section_show_entries. */
  check(key: SectionKey): boolean {
    const target = section(key), selection = this.#selections[target.id]!;
    if (selection.showAllEntries || selection.entriesToShow) return true;
    return target.children.some(child => this.check(child));
  }

  /** is_key_selected_callback for the section printing at the current level. */
  isKeySelected(current: Section, key: string): boolean {
    const selection = this.#selections[current.id];
    if (!selection) return false;
    return selection.showAllEntries || (selection.entriesToShow !== null && selection.entriesToShow.find(key) >= 0);
  }
}

/**
 * opt_show_entries: "section[=key,key...][:section...]" marks each matching section; a bare section name shows all of
 * its entries and, recursively, its children. Returns the first section name that matches nothing, as Native fails.
 */
export function parseShowEntries(selections: EntrySelections, arg: string): string | null {
  let p = 0;
  while (p < arg.length) {
    const name = getToken(arg, p, '=:');
    p = name.next;
    let entries: Dict | null = null, showAllEntries = false;
    if (arg[p] === '=') {
      p++;
      while (p < arg.length && arg[p] !== ':') {
        const entry = getToken(arg, p, ',:');
        p = entry.next;
        (entries ??= new Dict()).set(entry.token, '');
        if (arg[p] === ',') p++;
      }
    } else showAllEntries = true;
    if (selections.match(name.token, showAllEntries, entries) === 0) return name.token;
    if (p < arg.length) p++;
  }
  return null;
}

/** The do_show_* flags main derives from the selections (SET_DO_SHOW). */
export interface ShowFlags {
  readonly chapters: boolean; readonly error: boolean; readonly format: boolean; readonly frames: boolean; readonly libraryVersions: boolean;
  readonly packets: boolean; readonly pixelFormats: boolean; readonly programVersion: boolean; readonly programs: boolean; readonly streamGroups: boolean;
  readonly streams: boolean; readonly streamDisposition: boolean; readonly streamGroupDisposition: boolean; readonly streamGroupComponents: boolean;
  readonly chapterTags: boolean; readonly formatTags: boolean; readonly frameTags: boolean; readonly programTags: boolean; readonly streamGroupTags: boolean;
  readonly streamTags: boolean; readonly packetTags: boolean;
}

export function showFlags(selections: EntrySelections): ShowFlags {
  const c = (key: SectionKey): boolean => selections.check(key);
  return {
    chapters: c('CHAPTERS'), error: c('ERROR'), format: c('FORMAT'), frames: c('FRAMES'), libraryVersions: c('LIBRARY_VERSIONS'), packets: c('PACKETS'),
    pixelFormats: c('PIXEL_FORMATS') || c('PIXEL_FORMAT_FLAGS') || c('PIXEL_FORMAT_COMPONENTS'), programVersion: c('PROGRAM_VERSION'), programs: c('PROGRAMS'),
    streamGroupDisposition: c('STREAM_GROUP_DISPOSITION'), streamGroups: c('STREAM_GROUPS'), streamGroupComponents: c('STREAM_GROUP_COMPONENTS'), streams: c('STREAMS'),
    streamDisposition: c('STREAM_DISPOSITION') || c('PROGRAM_STREAM_DISPOSITION') || c('STREAM_GROUP_STREAM_DISPOSITION'),
    chapterTags: c('CHAPTER_TAGS'), formatTags: c('FORMAT_TAGS'), frameTags: c('FRAME_TAGS'), programTags: c('PROGRAM_TAGS'), streamGroupTags: c('STREAM_GROUP_TAGS'),
    streamTags: c('STREAM_TAGS') || c('PROGRAM_STREAM_TAGS') || c('STREAM_GROUP_STREAM_TAGS'), packetTags: c('PACKET_TAGS'),
  };
}
