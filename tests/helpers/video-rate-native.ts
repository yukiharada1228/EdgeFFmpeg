import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {pinnedReference} from './reference-identity.js';
export function nativeVideoRates(cases:readonly string[]):({num:string;den:string}|null)[]{
 const reference=pinnedReference(),library='.build/reference/libavutil/libavutil.a';
 if(createHash('sha256').update(readFileSync(library)).digest('hex')!==reference.libraries['libavutil/libavutil.a'])throw Error('Video-rate oracle library does not match the pinned reference');
 const directory=mkdtempSync(join(tmpdir(),'edge-video-rate-'));
 try{
  const source=join(directory,'oracle.c'),binary=join(directory,'oracle');
  writeFileSync(source,'#include <stdio.h>\n#include "libavutil/parseutils.h"\n#include "libavutil/log.h"\nint main(int argc,char **argv){av_log_set_level(AV_LOG_QUIET);for(int i=1;i<argc;i++){AVRational q={0};int status=av_parse_video_rate(&q,argv[i]);printf("%d %d %d\\n",status,q.num,q.den);}return 0;}\n');
  execFileSync('cc',['-O2','-I'+resolve('.build/reference'),'-I'+resolve('upstream/ffmpeg'),source,resolve(library),'-lm','-pthread','-o',binary]);
  const output=execFileSync(binary,[...cases],{encoding:'utf8',timeout:5000}).trim().split('\n');
  if(output.length!==cases.length)throw Error('Video-rate oracle row count mismatch');
  return output.map(line=>{const [status,num,den]=line.split(' ');if(status===undefined||num===undefined||den===undefined)throw Error('Invalid Native rate row');return Number(status)<0?null:{num,den};});
 }finally{rmSync(directory,{recursive:true,force:true});}
}
