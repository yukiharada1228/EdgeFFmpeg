import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
let root:string;let counter=0;
beforeAll(()=>{root=mkdtempSync(join(tmpdir(),'edgeffmpeg-audio-sources-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
async function frontend(maxBufferBytes=1<<22){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:maxBufferBytes,maxWriteBytes:maxBufferBytes});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<27,maxBufferBytes,maxPendingPackets:4,maxCpuTimeMs:60000}});
}
/** Native on `args` with the output at `out` (a fresh file under root), or its stderr and status. */
function reference(args:readonly string[],extension:string){
 const out=join(root,`native-${counter++}.${extension}`);
 const run=spawnSync(native,['-hide_banner','-v','error','-y',...args,out],{encoding:'utf8',timeout:60000});
 return {status:run.status,stderr:run.stderr,bytes:run.status===0?readFileSync(out):null};
}
async function candidate(ffmpeg:FFmpeg,args:readonly string[],extension:string){
 const name=`/edge-${counter++}.${extension}`,result=await ffmpeg.exec(['-y',...args,name]);
 return {result,name,bytes:result.exitCode===0?readFileSync(join(root,name.slice(1))):null,exists:existsSync(join(root,name.slice(1)))};
}
async function compare(ffmpeg:FFmpeg,args:readonly string[],extension:string,failures:string[]):Promise<void> {
 const expected=reference(args,extension),actual=await candidate(ffmpeg,args,extension),id=args.join(' ');
 if(expected.status!==0){failures.push(`${id}: native failed ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes!.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString('latin1').slice(0,600)}\n--\n${actual.bytes!.toString('latin1').slice(0,600)}`);
}
const sines=['sine=d=0.5','sine=f=440:d=2','sine=f=1000:b=4:d=1.3','sine=frequency=220.5:beep_factor=2.5:sample_rate=48000:duration=0.7','sine=880:0:8000:0.02:100','sine=f=0.37:d=0.2','sine=f=12345.678:r=22050:d=0.4',
 'sine=f=43999.9:d=0.05','sine=f=44099:d=0.05','sine=f=88200.25:d=0.05','sine=f=1e9+0.3:r=96000:d=0.05','sine=f=3:b=1000:r=7999:d=1.1','sine=d=0.05:samples_per_frame=1000+n*7','sine=d=0.1:samples_per_frame=0',
 'sine=d=0.1:samples_per_frame=-5','sine=d=0.3:samples_per_frame=if(lt(t\\,0.1)\\,256\\,333)','sine=d=0.2:samples_per_frame=pts/10+1','sine=d=0.2:samples_per_frame=TB*44100*100.5','sine=d=0.2:samples_per_frame=nan',
 'sine=d=0.2:samples_per_frame=1e30','sine=d=0.1:samples_per_frame=4294967296+64','sine=r=1:d=40:samples_per_frame=7','sine=f=440:r=2147483647:d=0.000001','sine=f=100.000001:r=1000000:d=0.01','sine=f=2.5:r=10:d=3','sine=d=1ms',
'sine=f=max:d=0.01','sine=f=default*2:d=0.05','sine=r=44.1k*2:d=0.02','sine=r=8000.5:d=0.01','sine=r=8001.5:d=0.01'];
const nulls=['anullsrc=d=0.2','anullsrc=r=48000:cl=stereo:d=0.3','anullsrc=cl=mono:d=0.1','anullsrc=cl=5.1:r=8000:n=333:d=0.5','anullsrc=mono:8000:100:0.02','anullsrc=cl=FL+FR+LFE:d=0.05','anullsrc=cl=0x7:d=0.05','anullsrc=cl=2:d=0.05',
 'anullsrc=cl=0x3f:n=1:d=0.001','anullsrc=n=65535:d=2','anullsrc=cl=7.1:d=0.1','anullsrc=cl=22.2:d=0.02','anullsrc=cl=quad(side):d=0.02','anullsrc=cl=FC+LFE:d=0.05','anullsrc=d=0','anullsrc=r=96000:d=0.0000104','anullsrc=channel_layout=downmix:sample_rate=11025:nb_samples=500:duration=0.13'];
it('matches native framecrc, framemd5 and WAV for sine and anullsrc option forms, frame sizes and source durations',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 for(const graph of [...sines,...nulls])for(const [output,extension]of [[['-f','framecrc'],'crc'],[['-f','framemd5'],'md5'],[['-bitexact','-f','wav'],'wav']] as const){await compare(ffmpeg,['-filter_complex',graph,...output],extension,failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe((sines.length+nulls.length)*3);
},600000);
it('matches native output -t, -to, -ss and -frames on bounded and endless sources, including the zero-sample recording time',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const graphs=['sine=d=0.1','sine','sine=d=0.3:samples_per_frame=300+n','anullsrc','anullsrc=r=48000:cl=mono:n=500:d=0.2','sine=r=8000:samples_per_frame=77','anullsrc=cl=5.1:r=22050:n=1000'];
 const times=[['-t','0.05'],['-t','0.0232'],['-t','0.00001'],['-t','0'],['-to','0.05'],['-ss','0.03','-t','0.02'],['-ss','0.01','-to','0.05'],['-ss','0.0232','-t','0.0232'],['-ss','0.03','-frames:a','2'],['-frames:a','3'],['-frames:a','0'],['-t','0.15','-frames:a','2'],['-ss','0.25','-t','0.1'],['-ss','0.5','-t','0.1']];
 for(const graph of graphs)for(const time of times){
  if(!graph.includes('d=')&&!time.includes('-t')&&!time.includes('-to')&&!time.some(option=>option.startsWith('-frames')))continue;
  for(const [output,extension]of [[['-f','framecrc'],'crc'],[['-f','wav'],'wav']] as const){await compare(ffmpeg,['-filter_complex',graph,...time,...output],extension,failures);runs++;}
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(graphs.length*times.length*2);
},600000);
it('matches native for every PCM codec and raw, WAV, W64, AU, AIFF, md5 and null outputs, with labels and metadata',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const codecs=['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le','pcm_f64le','pcm_alaw','pcm_mulaw','pcm_s16be','pcm_s24be','pcm_s32be','pcm_f32be','pcm_f64be','pcm_s8','pcm_u16le','pcm_u24be','pcm_u32le'];
 for(const graph of ['sine=f=523.25:b=3:d=0.3','anullsrc=cl=stereo:d=0.2:n=700'])for(const codec of codecs){await compare(ffmpeg,['-filter_complex',graph,'-c:a',codec,'-f','framemd5'],'md5',failures);runs++;}
 const files:readonly (readonly [readonly string[],string])[]=[[['-f','s16le'],'raw'],[['-c:a','pcm_f32le','-f','f32le'],'raw'],[['-c:a','pcm_u8','-f','u8'],'raw'],[[],'wav'],[['-c:a','pcm_f64le'],'wav'],[['-c:a','pcm_s24le','-bitexact'],'wav'],[['-c:a','pcm_u8'],'wav'],
  [[],'w64'],[[],'au'],[[],'aiff'],[['-f','md5'],'md5'],[['-f','crc'],'crc'],[['-ac','1','-f','framecrc'],'crc']];
 for(const graph of ['sine=f=440:d=1.5','sine=f=1000:d=0.5[tone]','anullsrc=cl=mono:d=0.4','anullsrc=cl=5.1:r=48000:d=0.3[a]','sine=r=96000:d=0.2'])for(const [options,extension]of files){
  const label=/\[(\w+)\]$/.exec(graph)?.[1],map=label?['-map',`[${label}]`]:[];
  if(options.includes('-ac')&&(graph.includes('5.1')||graph.includes('anullsrc')&&!graph.includes('mono'))||extension==='aiff'&&graph.includes('5.1'))continue;
  await compare(ffmpeg,['-filter_complex',graph,...map,...options],extension,failures);runs++;
 }
 for(const args of [['-ar','8000','-ac','1'],['-ar:a','8000','-ac:a','1','-vn','-sn','-dn']]){await compare(ffmpeg,['-filter_complex','sine=r=8000:d=0.1',...args,'-f','framecrc'],'crc',failures);runs++;}
 await compare(ffmpeg,['-filter_complex','anullsrc=cl=5.1:d=0.05','-ac','6','-f','framecrc'],'crc',failures);runs++;
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(2*codecs.length+5*files.length-2+3);
 // The null muxer opens nothing and writes nothing.
 const nullRun=await ffmpeg.exec(['-filter_complex','sine=d=0.2','-f','null','-']);expect(nullRun.exitCode,JSON.stringify(nullRun.diagnostics)).toBe(0);expect(nullRun.outputs).toEqual([]);
 expect(spawnSync(native,['-v','error','-filter_complex','sine=d=0.2','-f','null','-']).status).toBe(0);
},600000);
it('reports native diagnostics and statuses before any output for invalid descriptions, and refuses the unported forms explicitly',async()=>{
 const ffmpeg=await frontend();
 // [arguments, native status]: Native rejections keep their status; Native-valid but unported forms fail with status 1. No output is created.
 const cases:readonly (readonly [readonly string[],number])[]=[
  [['-filter_complex','sine=r=-1','-t','1'],222],[['-filter_complex','sine=f=-1:d=1'],222],[['-filter_complex','sine=d=-1'],222],[['-filter_complex','anullsrc=n=0','-t','1'],222],[['-filter_complex','anullsrc=n=65536','-t','1'],222],
  [['-filter_complex','anullsrc=d=-2','-t','1'],222],[['-filter_complex','anullsrc=cl=foo','-t','1'],234],[['-filter_complex','sine=d=x'],234],[['-filter_complex','sine=f=foo(:d=1'],234],[['-filter_complex','sine=d=1:foo=1'],8],
  [['-filter_complex','sine=d=1:samples_per_frame=foo('],234],[['-filter_complex','sine=d=1:enable=1'],176],[['-filter_complex','sine=d=0.02[a]'],234],[['-filter_complex','sine=d=0.02[a]','-map','[b]'],234],[['-filter_complex','sine=d=0.02','-map','0'],234],
  [['-filter_complex','sine=d=0.02','-c:a','copy'],234],[['-filter_complex','sine=d=0.1','-ss','0.05','-to','0.02'],234],
  // Native-valid, not ported: endless output, conversions, chains, several sources, other sources, stateful expressions, custom layouts, lavfi.
  [['-filter_complex','sine=d=0.02','-ac','2'],0],[['-filter_complex','sine=d=0.02','-ar','8000'],0],[['-filter_complex','anullsrc,anull','-t','0.01'],0],
  [['-filter_complex','sine=d=0.02;anullsrc=d=0.01'],0],[['-filter_complex','testsrc=d=0.1'],0],[['-filter_complex','aevalsrc=0:d=0.1'],0],[['-filter_complex','sine=d=0.02:samples_per_frame=random(0)*100'],0],[['-filter_complex','sine=f=0/0:d=0.02'],234],
  [['-filter_complex','anullsrc=d=0.02:cl=3c'],0],[['-filter_complex','anullsrc=d=0.02:cl=FR+FL'],0],[['-f','lavfi','-i','sine=d=0.02'],0],[['-filter_complex','sine=d=0.02:threads=2'],0],[['-filter_complex','anullsrc=cl=5.1:d=0.02','-f','aiff'],0]
 ];
 for(const [args,status]of cases){
  const extension=args.some(arg=>arg.startsWith('testsrc')||arg.includes(';'))?'nut':'wav';
  const expected=reference(args,extension);
  expect(expected.status,`${args.join(' ')}: ${expected.stderr}`).toBe(status);
  const actual=await candidate(ffmpeg,args,'wav');
  expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status===0?1:status);
  expect(actual.exists,args.join(' ')).toBe(false);
 }
 // Endless sources without an output limit are refused: Native itself never ends on them (not run here).
 // A duration rescaling to zero samples is endless too (sine treats 0 as no limit).
 for(const graph of ['sine','sine=d=0.00001','anullsrc','anullsrc=d=-0.000001']){const endless=await candidate(ffmpeg,['-filter_complex',graph],'wav');expect(endless.result.exitCode).toBe(1);expect(endless.result.diagnostics.at(-1)?.message).toMatch(/needs an output -t, -to or -frames limit/);expect(endless.exists).toBe(false);}
 // Range messages follow write_number.
 const range=await candidate(ffmpeg,['-filter_complex','sine=r=-1','-t','1'],'wav');
 expect(range.result.diagnostics.at(-1)?.message).toBe("Value -1.000000 for parameter 'r' out of range [1 - 2.14748e+09]; Error applying option 'r' to filter 'sine': Result too large");
 const duration=await candidate(ffmpeg,['-filter_complex','sine=d=-1'],'wav');
 expect(duration.result.diagnostics.at(-1)?.message).toBe("Value -1.000000 for parameter 'd' out of range [0 - 9.22337e+12]; Error applying option 'd' to filter 'sine': Result too large");
 // The nb_samples fallback warning reaches the diagnostics.
 const warned=await candidate(ffmpeg,['-filter_complex','sine=d=0.05:samples_per_frame=0','-f','framecrc'],'crc');
 expect(warned.result.diagnostics[0]?.message).toBe('[Parsed_sine_0] nb samples expression evaluated to 0, defaulting to 1024');
 // Frames beyond the buffer budget fail before the output opens.
 const small=await frontend(4096),budget=await candidate(small,['-filter_complex','anullsrc=n=4096:d=0.5'],'wav');
 expect(budget.result.exitCode).toBe(1);expect(budget.result.diagnostics.at(-1)?.code).toBe('resource-budget');expect(budget.exists).toBe(false);
},300000);
it('refuses audio source graphs on the timed video backend before any output',async()=>{
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-filter_complex','sine=d=0.1[a]','-map','[a]','-f','rawvideo','/timed.raw']);
 expect(result.exitCode).not.toBe(0);expect(existsSync(join(root,'timed.raw'))).toBe(false);
});
it('runs through the CLI launcher with native-identical bytes',()=>{
 const failures:string[]=[];
 for(const [args,extension]of [[['-filter_complex','sine=f=440:d=2'],'wav'],[['-filter_complex','anullsrc=r=48000:cl=stereo','-t','1'],'wav'],[['-filter_complex','sine=f=1000:b=2:d=0.4','-f','framemd5'],'md5'],[['-filter_complex','anullsrc=cl=mono','-ss','0.2','-t','0.3','-c:a','pcm_f32le','-f','f32le'],'raw']] as const){
  const expected=reference(args,extension),name=`cli-${counter++}.${extension}`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args,`/${name}`],{encoding:'utf8',timeout:120000});
  if(run.status!==0){failures.push(`${args.join(' ')}: ${run.status} ${run.stderr}`);continue;}
  if(!readFileSync(join(root,name)).equals(expected.bytes!))failures.push(`${args.join(' ')}: output differs`);
 }
 expect(failures.join('\n')).toBe('');
},300000);
