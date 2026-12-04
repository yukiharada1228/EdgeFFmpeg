import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {QoiCliCase} from './qoi-cli-cases.js';
/** Seekable virtual handles compare against a regular file, never pipe:0. */
export function qoiNativeCommand(row:QoiCliCase){
 const directory=row.nativeFile?mkdtempSync(join(tmpdir(),'edge-qoi-native-')):null;
 try{const path=directory?join(directory,'input'):'pipe:0';if(directory)writeFileSync(path,row.bytes);return spawnSync(resolve('.build/reference/ffmpeg'),['-v','error',...row.before,'-i',path,...row.after,'pipe:1'],{...(directory?{}:{input:row.bytes}),timeout:5000,maxBuffer:2097152});}
 finally{if(directory)rmSync(directory,{recursive:true,force:true});}
}
