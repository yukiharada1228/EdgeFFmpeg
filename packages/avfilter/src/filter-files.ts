// SPDX-License-Identifier: LGPL-2.1-or-later
// Read-only input files named by filter options (vf_lut3d.c lut3d/lut1d file=), which Native opens with fopen at filter
// init. Filter option parsers are synchronous and run wherever a graph is planned, so the command layer loads the files
// from the virtual filesystem before any planning and installs them here for the duration of the command.
import {VideoFilterParseError} from './video-ops/descriptor.js';
/** A file as the command layer found it: its bytes, or the errno its open(2) failed with. */
export type VideoFilterFile={readonly bytes:Uint8Array;readonly errno?:undefined}|{readonly bytes?:undefined;readonly errno:'ENOENT'|'ENOTDIR'|'EACCES'};
/** A refusal of the file table: a name it cannot load, a file nobody loaded, a conflicting concurrent installation. */
export class VideoFilterFileRefusal extends VideoFilterParseError {constructor(message:string){super(message,1,'unsupported-filter');}}
interface Entry {readonly file:VideoFilterFile;refs:number}
const installed=new Map<string,Entry>();
const sameFile=(a:VideoFilterFile,b:VideoFilterFile)=>{
 if(a.errno!==undefined||b.errno!==undefined)return a.errno===b.errno;
 const x=a.bytes!,y=b.bytes!;if(x===y)return true;if(x.length!==y.length)return false;
 for(let index=0;index<x.length;index++)if(x[index]!==y[index])return false;return true;
};
/** Absolute virtual paths without '.', '..' or empty components, NUL or backslash: the only names the command layer loads. */
export const filterFilePath=(path:string)=>path.startsWith('/')&&!/[\\\0]/.test(path)&&path.split('/').slice(1).every(part=>part!==''&&part!=='.'&&part!=='..');
/**
 * Runs `run` with `files` installed for filter option parsers. Installations nest and overlap (one entry per path with a
 * reference count); two overlapping commands may share a path only when they loaded the same content, and a conflicting
 * installation is refused before `run` starts, so a parser never reads another command's file.
 */
export async function withVideoFilterFiles<T>(files:ReadonlyMap<string,VideoFilterFile>,run:()=>Promise<T>|T):Promise<T>{
 for(const [path,file]of files){
  if(!filterFilePath(path))throw new VideoFilterFileRefusal(`Filter input files need an absolute virtual path: ${path}`);
  if(file.errno===undefined&&!(file.bytes instanceof Uint8Array))throw new TypeError('Invalid filter input file');
  const entry=installed.get(path);
  if(entry&&!sameFile(entry.file,file))throw new VideoFilterFileRefusal(`Filter input file ${path} is in use by a concurrent command with different contents`);
 }
 const acquired:string[]=[];
 for(const [path,file]of files){const entry=installed.get(path);if(entry)entry.refs++;else installed.set(path,{file:Object.freeze({...file}),refs:1});acquired.push(path);}
 try{return await run();}
 finally{for(const path of acquired){const entry=installed.get(path)!;if(--entry.refs===0)installed.delete(path);}}
}
/** The installed file at a path. A path nobody loaded is refused: the caller planned a graph outside withVideoFilterFiles. */
export function videoFilterFile(path:string,filter:string):VideoFilterFile{
 if(!filterFilePath(path))throw new VideoFilterFileRefusal(`${filter} file needs an absolute virtual path: ${path}`);
 const entry=installed.get(path);
 if(!entry)throw new VideoFilterFileRefusal(`${filter} file ${path} was not loaded for this command`);
 return entry.file;
}
