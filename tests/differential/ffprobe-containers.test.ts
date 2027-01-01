import {expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {InputNotFoundError} from '@edge-ffmpeg/core';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {verifyH264Reference} from '../helpers/h264-mp4-corpus.js';
import {nativeProbe,normalizeAddresses} from '../helpers/ffprobe-cases.js';
import {buildContainerFixtures} from '../helpers/ffprobe-container-cases.js';

/** In-memory VFS: the library path without any runtime adapter, with short reads. */
const memoryProbe=(files:ReadonlyMap<string,Uint8Array>)=>new FFprobe({filesystem:{async openRead(path){const bytes=files.get(path.replace(/^\//,''));if(!bytes)throw new InputNotFoundError(path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,1000));}};},async openWrite(){throw new Error('ffprobe never writes');}},maxReadBytes:1000});
const views=['default','json','json=c=1','default=nw=1','default=nk=1:nw=1'] as const;

it('matches Native ffprobe -show_streams/-show_format byte for byte on MP4/MOV, MPEG-TS and MP3 through the library and Node paths',async()=>{
 verifyH264Reference();
 const root=mkdtempSync(join(tmpdir(),'edge-ffprobe-containers-'));
 try{
  const fixtures=buildContainerFixtures(root),requests:string[][]=[];
  for(const name of fixtures.supported)for(const view of views)requests.push(['-v','error','-of',view,'-show_streams','-show_format',name]);
  for(const name of ['av-aac.mp4','multi-track.mp4','multi-video.mp4','h264-b2-mp3-44k.m2t','s44-tags-cbr96.mp3'])
   for(const select of ['v','V','a','a:1','v:0','1','2','s'])requests.push(['-v','error','-select_streams',select,'-of','json','-show_streams',name],['-v','error','-select_streams',select,'-show_streams','-show_format',name]);
  requests.push(['-v','error','-f','mp4','-show_format','av-aac.mp4'],['-v','error','-f','mov','-of','json','-show_streams','av-s16le.mov'],['-v','error','-f','mpegts','-show_streams','-show_format','mp2-44k.m2t'],['-v','error','-f','mp3','-of','json','-show_format','-show_streams','s44-joint-cbr128.mp3']);
  requests.push(['-v','error','-show_format','av-aac.mp4'],['-v','error','-of','json','-show_streams','mp3-only.mp4'],['-v','quiet','-show_streams','h264-main-b1.m2t'],['-v','error','av-aac.mp4'],['-v','error','-show_format','nomoov.mp4'],['-v','error','-of','json','-show_streams','nomoov.mp4'],['-v','quiet','-show_format','nomoov.mp4']);
  const node=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536}),memory=memoryProbe(fixtures.files);
  const mismatches:string[]=[];let compared=0;
  for(const args of requests){
   const expected=nativeProbe(root,args);
   for(const [path,probe] of [['node',node],['memory',memory]] as const){
    const ours=await probe.exec(args),detail:string[]=[];
    if(expected.status!==ours.exitCode)detail.push(`exit ${expected.status} vs ${ours.exitCode}: ${ours.stderr}`);
    else if(!Buffer.from(ours.stdout).equals(expected.stdout))detail.push(`stdout\n--native--\n${expected.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}`);
    if(!detail.length&&normalizeAddresses(expected.stderr)!==normalizeAddresses(ours.stderr))detail.push(`stderr ${JSON.stringify(expected.stderr)} vs ${JSON.stringify(ours.stderr)}`);
    if(detail.length)mismatches.push(`[${path}] ${args.join(' ')}\n${detail.join('\n')}`);
   }
   compared++;
  }
  expect(mismatches.slice(0,6).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
  expect(compared).toBe(requests.length);
  // Refusals where Native succeeds: exit 1, no stdout, a reason, on both paths.
  for(const name of fixtures.refused){
   expect(nativeProbe(root,['-v','error','-show_streams',name]).status,name).toBe(0);
   for(const probe of [node,memory]){
    const result=await probe.exec(['-v','error','-of','json','-show_streams','-show_format',name]);
    expect(result.exitCode,name).toBe(1);expect(result.stdout.length,name).toBe(0);expect(result.error?.code,name).toBe('unsupported-command');expect(result.stderr,name).toMatch(/not (supported|implemented)/);
   }
  }
  // mov_probe's MOV-packed MPEG-PS check: Native opens the file with probe_score=5; the port refuses without output.
  for(const name of fixtures.lowScore){
   const expected=nativeProbe(root,['-v','error','-show_format',name]);
   expect(expected.status,name).toBe(0);expect(expected.stdout.toString('latin1'),name).toContain('probe_score=5\n');
   for(const probe of [node,memory]){
    const result=await probe.exec(['-v','error','-show_streams','-show_format',name]);
    expect(result.exitCode,name).toBe(1);expect(result.stdout.length,name).toBe(0);expect(result.error?.code,name).toBe('unsupported-command');expect(result.stderr,name).toMatch(/low probe score 5/);
   }
  }
  // The no-edit-list fixtures really have an mvhd duration unlike Native's format duration (which they match above).
  for(const name of ['av-aac-noeditlist.mp4','mp3-only-noeditlist.mp4']){
   const bytes=fixtures.files.get(name)!,at=Buffer.from(bytes).indexOf('mvhd'),view=new DataView(bytes.buffer,bytes.byteOffset+at+4);
   expect(view.getUint8(0),name).toBe(0);
   const mvhd=(view.getUint32(16)/view.getUint32(12)).toFixed(6),native=/duration=([\d.]+)/.exec(nativeProbe(root,['-v','error','-show_entries','format=duration',name]).stdout.toString('latin1'))![1];
   expect(mvhd,name).not.toBe(native);
  }
  // The Node CLI launcher prints the same stdout bytes and exit statuses.
  for(const args of [['-v','error','-show_streams','-show_format','multi-track.mp4'],['-v','error','-of','json','-show_streams','-show_format','h264-b2-mp3-44k.m2t'],['-v','error','-of','json','-show_format','s44-tags-cbr96.mp3'],['-v','error','-show_format','nomoov.mp4'],['-v','error','-show_streams','-show_format','av-aac-noeditlist.mp4']]){
   const expected=nativeProbe(root,args),cli=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--',...args],{timeout:60000,maxBuffer:16<<20});
   expect(cli.status,args.join(' ')).toBe(expected.status);expect(Buffer.from(cli.stdout).equals(expected.stdout),args.join(' ')).toBe(true);expect(normalizeAddresses(cli.stderr.toString('latin1'))).toBe(normalizeAddresses(expected.stderr));
  }
  {const cli=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--','-v','error','-show_format','mpegps.mov'],{timeout:60000,maxBuffer:16<<20});
   expect(cli.status).toBe(1);expect(cli.stdout.length).toBe(0);expect(cli.stderr.toString('latin1')).toMatch(/low probe score 5/);}
  console.log(`ffprobe containers differential: ${compared} command lines x 2 paths, ${fixtures.supported.length} supported and ${fixtures.refused.length} refused and ${fixtures.lowScore.length} low-score fixtures`);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
