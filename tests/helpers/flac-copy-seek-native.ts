import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';import {pinnedReference} from './reference-identity.js';
/** Independent current-host development oracle, never imported by Worker entries. */
export function nativeFlacOutput(input:Uint8Array,args:readonly string[]):Buffer{
 const pin=pinnedReference(),binary=resolve('.build/reference/ffmpeg'),hash=()=>createHash('sha256').update(readFileSync(binary)).digest('hex');if(hash()!==pin.ffmpeg)throw Error('Changed Native FLAC output reference');
 const root=mkdtempSync(join(tmpdir(),'edge-flac-copy-seek-oracle-'));
 try{writeFileSync(join(root,'in.flac'),input);const native=args.map(arg=>arg==='/in.flac'?join(root,'in.flac'):arg==='/out'?join(root,'out'):arg);const run=spawnSync(binary,['-nostdin','-hide_banner','-loglevel','error','-y',...native],{encoding:'utf8',timeout:10000,maxBuffer:1048576});if(run.error||run.signal||run.status!==0)throw Error('Native FLAC output failed: '+run.stderr);if(hash()!==pin.ffmpeg)throw Error('Changed Native FLAC output reference');return readFileSync(join(root,'out'));}finally{rmSync(root,{recursive:true,force:true});}
}

/** Compatibility name retained for existing packet-copy tests. */
export const nativeFlacCopy=nativeFlacOutput;
