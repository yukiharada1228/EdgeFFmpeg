/** Every container format the PCM backend routes: one line per format, exported under its -f name, kept in alphabetical order.
 * Probes, extension mapping, listings and lookups never depend on line order: registry-table.ts sorts explicitly.
 * docs/contributing/container-registry.md is the recipe for adding a line.
 */
export {aiff} from './formats/aiff.js';
export {au} from './formats/au.js';
export {avi} from './avi.js';
export {avr} from './avr.js';
export {caf} from './caf.js';
export {crc} from './hash/hash-mux.js';
export {epaf} from './epaf.js';
export {flac} from './flac/encode-mux.js';
export {flv} from './flv/pcm.js';
export {framecrc} from './formats/framecrc.js';
export {framehash} from './hash/hash-mux.js';
export {framemd5} from './hash/hash-mux.js';
export {hash} from './hash/hash-mux.js';
export {ircam} from './ircam.js';
export {matroska} from './formats/matroska.js';
export {md5} from './hash/hash-mux.js';
export {mp2} from './mp2-raw.js';
export {nistsphere} from './nistsphere.js';
export {nullMuxer as null} from './hash/null-mux.js';
export {oga} from './ogg/encode-mux.js';
export {ogg} from './ogg/encode-mux.js';
export {nut} from './nut/descriptor.js';
export {pvf} from './pvf.js';
export * from './formats/raw-pcm.js';
export {rso} from './rso.js';
export {sds} from './sds.js';
export {sox} from './sox.js';
export {streamhash} from './hash/hash-mux.js';
export {w64} from './formats/w64.js';
export {wav} from './formats/wav.js';
export {wve} from './wve.js';
