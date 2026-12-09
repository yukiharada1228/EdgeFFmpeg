import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {filterTopologyNames,supportsVideoPath,padAudio} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {pinnedPngEncoderReference,pinnedPngCliReference,hasPngEncoderReferencePin,hasPngCliReferencePin} from '../helpers/png-reference.js';
import {verifyPngProfile} from '../../tools/png-reference/verify.mjs';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat,PackedSampleFormat} from '@edge-ffmpeg/swresample';
import {encodePcm} from '@edge-ffmpeg/avcodec';
import {frameCrcChecksum} from '@edge-ffmpeg/containers';
// Audio apad: finite silence packets (packages/avfilter/src/pad.ts).
it('matches native finite apad silence packets timestamps and checksums for packed and planar audio',async()=>{
  const formats:[PackedSampleFormat,string,number][]=[['u8','u8',1],['s16','s16le',2],['s32','s32le',4],['flt','f32le',4],['dbl','f64le',8]];
  for(const [format,raw,width]of formats)for(const channels of [1,2,6])for(const planar of [false,true])for(const padding of [0,1,10]){
    const samples=13,data=new Uint8Array(samples*channels*width),view=new DataView(data.buffer);for(let i=0;i<samples*channels;i++){if(width===1)view.setUint8(i,(i*37)&255);else if(format==='s16')view.setInt16(i*2,(i*3137)%65536-32768,true);else if(format==='s32')view.setInt32(i*4,Math.imul(i+1,2654435761),true);else if(width===4)view.setFloat32(i*4,(i%17-8)/16,true);else view.setFloat64(i*8,(i%17-8)/16,true);}
    const sampleFormat=`${format}${planar?'p':''}` as AudioSampleFormat,expected=execFileSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0','-f',raw,'-ar','8000','-ac',String(channels),'-i','pipe:0','-af',`aformat=sample_fmts=${sampleFormat},asetnsamples=5:p=0,apad=pad_len=${padding}:packet_size=7`,'-bitexact','-f','framecrc','-'],{input:data,encoding:'utf8'}).split('\n').filter(line=>line.startsWith('0,')).map(line=>{const fields=line.split(',').map(value=>value.trim());return {pts:BigInt(fields[2]!),samples:BigInt(fields[3]!),bytes:Number(fields[4]),crc:Number(fields[5])};});
    async function* input():AsyncIterable<AudioFrameData>{for(let offset=0;offset<samples;offset+=5){const count=Math.min(5,samples-offset);yield convertAudioFrame({sampleRate:8000,channels,channelLayout:channels===1?'mono':channels===2?'stereo':'5.1',sampleFormat:format,samples:count,planes:[data.slice(offset*channels*width,(offset+count)*channels*width)],pts:{value:BigInt(offset),timeBase:{num:1n,den:8000n}}},sampleFormat,{maxFrameBytes:4096});}}
    const actual=[];for await(const frame of padAudio(input(),{padSamples:BigInt(padding),packetSamples:7,maxFrameBytes:4096})){const packet=encodePcm(frame,'pcm_s16le',{maxFrameBytes:4096});actual.push({pts:packet.pts,samples:packet.duration,bytes:packet.data.length,crc:frameCrcChecksum(packet.data)});}expect(actual,`${sampleFormat}/${channels}/${padding}`).toEqual(expected);
  }
});
// Video pad (packages/avfilter/src/video-ops/pad.ts) through the CLI backends.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** The certified pad formats: every one is a declared rawvideo source at an even and an odd size (12 frames, 25 and 7 fps). */
export const formats=['gray','yuv420p','yuv422p','yuv444p','yuva420p','nv12','rgb24','bgr24','rgba','bgra'] as const;
export const sizes=[{size:'8x6',rate:'25'},{size:'7x5',rate:'7'}] as const;
export const sources=formats.flatMap(format=>sizes.map(({size,rate})=>({name:`${format}-${size}`,format,size,rate})));
/** Fixed sizes, centring expressions, w/h=0 fallbacks, aspect, x/y=-1 centring, the colour forms, letterbox scale, crop and
 * a frame operator after pad. Rows that Native fails (w=0 or h=0 on odd subsampled sizes round below the input) compare statuses. */
export const chains=[
 'pad=12:10','pad=iw+4:ih+4:(ow-iw)/2:(oh-ih)/2','pad=0:ih+4:0:2','pad=w=iw+2:h=0:x=2','pad=iw+6:ih+2:-1:-1',
 'setsar=1,pad=aspect=16/9:color=0x3060a0','pad=width=iw+4:height=ih+2:x=2:y=1:color=0x4080c0','pad=iw+2:ih+4:x=1:y=3:color=#ff8000c0',
 'pad=iw+3:ih+3:1:2:black@0.5','pad=iw+4:ih+4:2:2:0x20e060@0.5','scale=6:4,pad=10:8:(ow-iw)/2:(oh-ih)/2','scale=8:4,pad=w=8:h=8:x=-1:y=-1:color=#102030',
 'crop=4:4:1:1,pad=8:8:2:2:0x00ff00','pad=iw*2:ih*2:iw/2:ih/2,hflip'
] as const;
/** Input and output time options, frame limits and output CFR. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.08'],[]],[['-t','0.32'],[]],[[],['-r','10']],[[],['-frames:v','3']],[['-ss','0.04'],['-r','30']]];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pad-'));
 for(const source of [...sources,{name:'gbrp-8x6',format:'gbrp',size:'8x6'}]){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,12);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
 // Image pipes for the media backend refusals, made by the pinned builds.
 for(const codec of ['bmp','pbm','qoi'])execFileSync(native,['-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','8x6','-framerate','25','-i',join(root,'rgb24-8x6'),'-pix_fmt',codec==='pbm'?'monob':'rgb24','-c:v',codec,'-f','image2pipe',join(root,codec)]);
 if(hasPngEncoderReferencePin)writeFileSync(join(root,'png'),execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','8x6','-framerate','25','-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:inputs.get('rgb24-8x6')!}));
},60000);
afterAll(()=>{try{localReferenceIdentity();if(hasPngEncoderReferencePin)verifyPngProfile(process.cwd(),'encoder');if(hasPngCliReferencePin)verifyPngProfile(process.cwd(),'cli');}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:256,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(binary:string,name:string,args:readonly string[]){
 if(binary!==native){const run=spawnSync(binary,['-v','error',...args.map(arg=>arg==='/in'?'pipe:0':arg==='/out'?'pipe:1':arg)],{input:readFileSync(join(root,name)),timeout:10000,maxBuffer:1<<20});return {status:run.status,bytes:run.status===0?run.stdout:null,stderr:String(run.stderr)};}
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(binary,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:10000});
 return {status:run.status,bytes:run.status===0?readFileSync(out):null,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(native,name,args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** Every source, chain, time profile and output runs on the activation actors and the timed executor; the other four schedulers take every fourth row.
 * The timed executor (pull) runs the chains whose operators all carry the timed flag (setsar and crop are actor-only). */
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
/** Native's only failures in the matrix: w=0, h=0 or aspect sizes of odd inputs that ff_draw_round_to_sub rounds below the input,
 * or below the input area at its offset. */
const configurationError=/Padded dimensions cannot be smaller than input dimensions\.|Input area \d+:\d+:\d+:\d+ not within the padded area 0:0:\d+:\d+ or zero-sized/;
it.each(schedulers)('matches Native pad through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0,nativeFailures=0,row=0;
 for(const source of sources)for(const chain of chains)for(const [before,after]of times)for(const [index,output]of outputs.entries()){
  if(row++%stride||scheduler==='pull'&&!filterTopologyNames(chain).every(name=>supportsVideoPath(name,'timed')))continue;
  // -filter_complex covers half of the rows so both entry points see every chain and time profile.
  const complex=(chains.indexOf(chain)+times.findIndex(time=>time[0]===before&&time[1]===after)+index+sources.indexOf(source))%2===1;
  const filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
  const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...output,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${source.name} ${args.join(' ')}`;
  checked++;
  if(expected.status!==0){
   const message=configurationError.exec(expected.stderr)?.[0];nativeFailures++;
   if(expected.status!==234||!message||source.size!=='7x5')failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);
   if(actual.result.exitCode!==expected.status||actual.opens!==0)failures.push(`${id}: native ${expected.status}, candidate ${actual.result.exitCode} opens ${actual.opens}`);
   else if(JSON.stringify(actual.result.diagnostics.at(-1))!==JSON.stringify({code:'invalid-arguments',message}))failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);
   continue;
  }
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 const total=sources.length*chains.length*times.length*outputs.length;
 const timedChains=chains.filter(chain=>filterTopologyNames(chain).every(name=>supportsVideoPath(name,'timed'))).length;
 expect(checked).toBe(scheduler==='pull'?total/chains.length*timedChains:Math.ceil(total/stride));expect(nativeFailures).toBeLessThan(checked/10);
},1800000);
/** Native ff_filter_opt_parse whitespace, trailing separators, aliases, shorthand and overrides. */
export const syntax=['pad=12:10:','pad=w=12:h=10:','pad=12 :10',' pad = w = iw+2 : h = ih+2 :','pad=width= 12:height=10','pad=w=iw+2:width=iw+4:h=ih:height=ih+2','pad=12:10:2:2:black:init:0','pad=12:10:2:2:0x123456:eval=init:aspect=0','pad=x=2:y=1:w=12:h=10','pad=12:10:x=1:x=3','pad=12:10:0:0:#AbCdEf','pad=12:10:0:0:0xff000000@0x40','pad=iw+2:ih:1:0:black@.25','pad=12:10:2:2:black:0','pad=12:10:2:2:eval=-0','pad=12:10:2:2:eval=-00','pad=12:10:2:2:eval=+0','pad=','pad'];
it('matches Native trailing separators, option whitespace, aliases and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-8x6')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(native,source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},120000);
/** Option errors (8, 222, 234 at option time) and config_input errors (234), each with the Native message. */
export const errors:readonly (readonly [string,string,number,string])[]=[
 ['yuv420p-8x6','pad=w=10:bogus=1',8,"Error applying option 'bogus' to filter 'pad': Option not found"],
 ['yuv420p-8x6','pad=eval=2',222,"Error applying option 'eval' to filter 'pad': Result too large"],
 ['yuv420p-8x6','pad=eval=-1',222,"Error applying option 'eval' to filter 'pad': Result too large"],
 ['yuv420p-8x6','pad=aspect=-1',222,"Error applying option 'aspect' to filter 'pad': Result too large"],
 ['yuv420p-8x6','pad=10:10:0:0:black:init:1/0',222,"Error applying option 'aspect' to filter 'pad': Result too large"],
 ['yuv420p-8x6','pad=10:10:0:0:black:init:0/0',234,"Error applying option 'aspect' to filter 'pad': Invalid argument"],
 ['yuv420p-8x6','pad=aspect=abc',234,"Error applying option 'aspect' to filter 'pad': Invalid argument"],
 ['yuv420p-8x6','pad=10:10:0:0:0x12345',234,"Error applying option 'color' to filter 'pad': Invalid argument"],
 ['yuv420p-8x6','pad=10:10:0:0:#ff00zz',234,"Error applying option 'color' to filter 'pad': Invalid argument"],
 ['yuv420p-8x6','pad=10:10:0:0:black@2',234,"Error applying option 'color' to filter 'pad': Invalid argument"],
 ['yuv420p-8x6','pad=1:2:3:4:black:init:0:9',234,"No option name near '9'"],
 ['yuv420p-8x6','pad=w=10:bogus=1:eval=2',8,"Error applying option 'bogus' to filter 'pad': Option not found"],
 ['yuv420p-8x6','pad=4:4',234,'Padded dimensions cannot be smaller than input dimensions.'],
 ['yuv420p-8x6','pad=-10:10',234,'Padded dimensions cannot be smaller than input dimensions.'],
 ['rgb24-8x6','pad=12:-2',234,'Padded dimensions cannot be smaller than input dimensions.'],
 ['yuv420p-8x6','pad=aspect=16/9',234,'Padded dimensions cannot be smaller than input dimensions.'],
 ['yuv420p-7x5','pad=9:9:2:2',234,'Input area 2:2:9:7 not within the padded area 0:0:8:8 or zero-sized'],
 ['yuv422p-7x5','pad=9:7:2:1',234,'Input area 2:1:9:6 not within the padded area 0:0:8:7 or zero-sized'],
 ['yuv420p-8x6','pad=foo',234,"Error when evaluating the expression 'foo'"],
 ['yuv420p-8x6','pad=iw+2:ih+2:y=bar',234,"Error when evaluating the expression 'bar'"],
 ['yuv420p-8x6','pad=0/0',234,"Error when evaluating the expression '0/0'"],
 ['gray-8x6','pad=iw+2:(1',234,"Error when evaluating the expression '(1'"]
];
it('fails invalid pad options and configurations in both builds with the Native status and message before opening output',async()=>{
 for(const [name,chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===name)!,args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(native,source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(expected.status,chain).toBe(status);expect(expected.stderr,chain).toContain(message);
  expect(actual.result.exitCode,`${chain}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],chain).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),chain).toEqual({code:'invalid-arguments',message});
 }
 // Native fails these too (the timeline option, names outside the colour table); the candidate refuses them. w reading x sees an
 // uninitialized double in Native, so its outcome varies between runs; the candidate refuses it as well.
 for(const chain of ['pad=enable=1','pad=10:10:0:0:nocolor','pad=w=x+10','pad=h=y+ih']){const source=sources[2]!,args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'];if(!/[xy]\+/.test(chain))expect(reference(native,source.name,args).status,chain).not.toBe(0);const actual=await candidate(inputs.get(source.name)!,args,'activation');expect(actual.result.exitCode,chain).toBe(1);expect(actual.opens,chain).toBe(0);expect(actual.result.diagnostics.at(-1)?.code,chain).toBe('unsupported-filter');}
},180000);
it('refuses unproven pad combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-8x6')!,odd=sources.find(source=>source.name==='yuv420p-7x5')!,gbrp={name:'gbrp-8x6',format:'gbrp',size:'8x6',rate:'25'};
 const timed:readonly [typeof raw|typeof gbrp,readonly string[],string][]=[
  [raw,['-vf','pad=12:10:2:2:eval=frame'],'pad eval=frame is not implemented'],
  [raw,['-vf','pad=12:10:2:2:eval=1'],'pad eval=frame is not implemented'],
  // Native reads the uninitialized var_values slot of x (first x evaluation) or y (the y evaluation) and succeeds.
  [raw,['-vf','pad=12:10:x=x+2'],"pad x expressions reading x are not implemented: 'x+2'"],
  [raw,['-vf','pad=12:10:y=y+2'],"pad y expressions reading y are not implemented: 'y+2'"],
  [raw,['-vf','pad=12:10:x=x*0+2:y=y*0+2'],"pad x expressions reading x are not implemented: 'x*0+2'"],
  [raw,['-vf','pad=12:10:x=2:y=y*0+2'],"pad y expressions reading y are not implemented: 'y*0+2'"],
  [raw,['-vf','pad=12:10:2:2:red'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] pad colors with an optional @alpha are implemented'],
  [raw,['-vf','pad=12:10:2:2:random'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] pad colors with an optional @alpha are implemented'],
  [raw,['-vf','pad=12:10:2:2:ff0000'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] pad colors with an optional @alpha are implemented'],
  [raw,['-vf','setsar=1,pad=12:10:2:2:black:aspect=1.5'],'Only integer and N/D pad aspect values are implemented'],
  [raw,['-vf',"pad=w=\\'iw+2\\'"],'Quoted or escaped pad options are not implemented'],
  [raw,['-vf','pad=w=iw+2:threads=2'],'pad generic option threads is not implemented'],
  [gbrp,['-vf','pad=12:10:2:2'],'pad pixel format gbrp is not implemented'],
  [raw,['-vf','format=nv21,pad=12:10:2:2'],'pad pixel format nv21 is not implemented'],
  [raw,['-vf','format=argb,pad=12:10:2:2'],'pad pixel format argb is not implemented'],
  [odd,['-vf','hflip,pad=12:10:2:2'],'pad of odd-height vertically subsampled frames from a filter is not implemented'],
  [raw,['-vf','scale=7:5,pad=12:10:2:2'],'pad of odd-height vertically subsampled frames from a filter is not implemented'],
  [raw,['-filter_complex','[0:v]split[a][b];[a]pad=12:10[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],'pad in graphs with several inputs, outputs, split or join filters is not implemented'],
  [raw,['-filter_complex','[0:v]pad=8:6[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],'pad in graphs with several inputs, outputs, split or join filters is not implemented'],
  [raw,['-filter_complex','[0:v]split[a][b];[a][b]vstack,pad=10:14[out]','-map','[out]'],'pad in graphs with several inputs, outputs, split or join filters is not implemented']
 ];
 for(const [source,options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,expected=reference(native,source.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg)),actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths: rawvideo, image pipes, -filter_complex and several inputs.
 const rgb=sources.find(source=>source.name==='rgb24-8x6')!;
 const media:[string,string,readonly string[],readonly string[]][]=[
  [native,raw.name,declared(raw),['-vf','pad=12:10:2:2']],
  [native,raw.name,declared(raw),['-filter_complex','[0:v]pad=iw+2:ih+2:1:1[out]','-map','[out]']],
  [native,rgb.name,declared(rgb),['-vf','scale=6:4,pad=8:6:-1:-1']],
  [native,'bmp',['-f','image2pipe','-framerate','25'],['-vf','pad=12:10:2:2']],
  [native,'pbm',['-f','image2pipe','-framerate','7'],['-vf','hflip,pad=10:8:1:1']],
  [native,'qoi',['-f','image2pipe'],['-vf','pad=iw+4:ih+4:-1:-1:0x4080c0']],
  [native,'bmp',['-f','bmp_pipe'],['-vf','pad=10:8']],
  ...(hasPngEncoderReferencePin&&hasPngCliReferencePin?[[pinnedPngCliReference(),'png',['-f','image2pipe','-c:v','png','-framerate','7'],['-vf','pad=12:10:2:2']] as [string,string,readonly string[],readonly string[]],[pinnedPngCliReference(),'png',['-f','image2pipe','-c:v','png','-framerate','25'],['-vf','scale=4:4,pad=8:8:2:2']] as [string,string,readonly string[],readonly string[]]]:[])
 ];
 for(const [binary,name,before,options]of media){
  const args=['-cpuflags','0',...before,'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=`${name} ${options.join(' ')}`,expected=binary===native?reference(binary,name,args):{status:null,stderr:''},actual=await candidate(readFileSync(join(root,name)),args,'media');
  // The pinned PNG filter oracle is built without pad, so its PNG rows check the candidate refusal only.
  if(binary===native)expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).not.toBe(0);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'pad is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
