import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import {ffv1Frame,ffv1Profiles,concat} from '../helpers/ffv1-cases.js';
pinnedReference();
let root='';
beforeAll(()=>{root=mkdtempSync(join(tmpdir(),'edge-ffv1-cli-'));});afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

async function edge(bytes:Uint8Array,args:readonly string[]){
 const parts:Uint8Array[]=[];let committed=false,reads=0,writes=0;
 const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:4194304,maxPendingPackets:8,maxCpuTimeMs:20000},filesystem:{async openRead(){reads++;return {size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){writes++;return {async write(data:Uint8Array){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}});
 const result=await api.exec(args.map(arg=>arg==='INPUT'?'/input':arg==='OUTPUT'?'/output':arg));
 return {result,output:concat(parts),committed,reads,writes};
}
function native(bytes:Uint8Array,args:readonly string[]){const input=join(root,'input');writeFileSync(input,bytes);return spawnSync('.build/reference/ffmpeg',['-nostdin','-v','error',...args.map(arg=>arg==='INPUT'?input:arg==='OUTPUT'?'pipe:1':arg)],{timeout:60000,maxBuffer:1<<26});}
const sequence=['gradient','noise','stripes','flat'] as const;
const input=(pixel:'yuv420p'|'yuv422p'|'yuv444p'|'yuva420p'|'gray'|'bgr0'|'bgra',w:number,h:number,count=4)=>concat(Array.from({length:count},(_,i)=>ffv1Frame(pixel,w,h,sequence[i%4]!,i+7).wire));

const cases=(['yuv420p','yuv422p','yuva420p','gray','bgr0','bgra'] as const).flatMap(pixel=>ffv1Profiles.filter(profile=>['default','level0','level1','coder1-context1','slices4','gop3-coder2','slicecrc0','level2-experimental','qtable8bit'].includes(profile.name)).flatMap(profile=>(['framecrc','rawvideo'] as const).map(format=>({pixel,profile:profile.name,args:profile.args,format}))));
it.each(cases)('CLI rawvideo -> ffv1 $pixel $profile $format matches Native bytes',async({pixel,args,format})=>{
 const bytes=input(pixel,48,36),command=['-f','rawvideo','-pixel_format',pixel,'-video_size','48x36','-i','INPUT','-c:v','ffv1',...args,'-f',format,'OUTPUT'];
 const reference=native(bytes,command),actual=await edge(bytes,command);
 expect(reference.status,String(reference.stderr)).toBe(0);
 expect(actual.result.exitCode,JSON.stringify(actual.result.diagnostics)).toBe(0);expect(actual.committed).toBe(true);
 expect(Buffer.from(actual.output)).toEqual(Buffer.from(reference.stdout));
},60000);

it.each([
 {name:'bitexact framecrc',before:[],after:['-bitexact','-f','framecrc']},
 {name:'frame limit',before:[],after:['-frames:v','2','-f','framecrc']},
 {name:'fractional rate',before:['-framerate','30000/1001'],after:['-f','framecrc']},
 {name:'named coder and qtable constants',before:[],after:['-coder','range_tab','-qtable','greater8bit','-f','framecrc']},
 {name:'explicit same pix_fmt and map',before:[],after:['-map','0:v','-pix_fmt','yuv420p','-an','-f','rawvideo']},
 {name:'odd geometry',before:[],after:['-f','framecrc'],size:[63,37]},
 {name:'gop 0 (all intra extradata flag)',before:[],after:['-g','0','-f','framecrc']},
 {name:'gop 1',before:[],after:['-g','1','-coder','1','-f','framecrc']}
])('CLI $name matches Native',async({before,after,size})=>{
 const [w,h]=size??[32,24],bytes=input('yuv420p',w!,h!),command=[...before,'-f','rawvideo','-pixel_format','yuv420p','-video_size',`${w}x${h}`,'-i','INPUT','-c:v','ffv1',...after,'OUTPUT'];
 const reference=native(bytes,command),actual=await edge(bytes,command);
 expect(reference.status,String(reference.stderr)).toBe(0);expect(actual.result.exitCode,JSON.stringify(actual.result.diagnostics)).toBe(0);
 expect(Buffer.from(actual.output)).toEqual(Buffer.from(reference.stdout));
},60000);

it.each(['','-pix_fmt gbrp'])('CLI gbrp input is auto-converted to bgr0 like Native (%s)',async extra=>{
 const w=20,h=10,planes=[0,1,2].map(p=>Uint8Array.from({length:w*h},(_,i)=>(i*(p+3)+p*71)&255)),bytes=concat(planes),command=['-f','rawvideo','-pixel_format','gbrp','-video_size',`${w}x${h}`,'-i','INPUT','-c:v','ffv1',...(extra?extra.split(' '):[]),'-f','framecrc','OUTPUT'];
 const reference=native(bytes,command),actual=await edge(bytes,command);
 expect(reference.status).toBe(0);expect(actual.result.exitCode,JSON.stringify(actual.result.diagnostics)).toBe(0);expect(Buffer.from(actual.output)).toEqual(Buffer.from(reference.stdout));
});

it.each([
 {args:['-level','2'],status:183},
 {args:['-level','1','-slices','4'],status:234},
 {args:['-slices','5'],status:178},
 {args:['-slicecrc','2'],status:183}
])('CLI encoder initialization failure $args matches the Native exit status without output',async({args,status})=>{
 const bytes=input('yuv420p',32,24,2),command=['-f','rawvideo','-pixel_format','yuv420p','-video_size','32x24','-i','INPUT','-c:v','ffv1',...args,'-f','framecrc','OUTPUT'];
 const reference=native(bytes,command),actual=await edge(bytes,command);
 expect(reference.status).toBe(status);expect(actual.result.exitCode).toBe(status);expect(actual.committed).toBe(false);expect(actual.writes).toBe(0);expect(actual.reads).toBe(0);
 const message=/\[ffv1 @ [^\]]*\] (.*)/.exec(String(reference.stderr))![1]!;expect(JSON.stringify(actual.result.diagnostics)).toContain(message.replace(/\(ex:.*$/,''));
});

it.each([
 {name:'two-pass golomb (Native EINVAL)',after:['-pass','1','-passlogfile','PASSLOG','-f','framecrc'],nativeOk:false},
 {name:'two-pass range coder (Native writes stats)',after:['-pass','1','-coder','1','-passlogfile','PASSLOG','-f','framecrc'],nativeOk:true},
 {name:'remap mode',after:['-remap_mode','dualrle','-f','framecrc'],nativeOk:false},
 {name:'Matroska muxing',after:['-f','matroska'],nativeOk:true},
 {name:'AVI muxing',after:['-f','avi'],nativeOk:true},
 {name:'high bit depth conversion',after:['-pix_fmt','yuv420p10le','-f','framecrc'],nativeOk:true},
 {name:'version 4',after:['-level','4','-strict','-2','-f','framecrc'],nativeOk:true}
])('CLI refuses $name before opening media',async({after,nativeOk})=>{
 const bytes=input('yuv420p',32,24,2),command=['-f','rawvideo','-pixel_format','yuv420p','-video_size','32x24','-i','INPUT','-c:v','ffv1',...after.map(arg=>arg==='PASSLOG'?join(root,'passlog'):arg),'OUTPUT'];
 const reference=native(bytes,command);expect(reference.status===0,String(reference.stderr)).toBe(nativeOk);
 const actual=await edge(bytes,command.map(arg=>arg.startsWith(root)?'/passlog':arg));
 expect(actual.result.exitCode).not.toBe(0);expect(actual.committed).toBe(false);expect(actual.writes).toBe(0);
 if(!after.includes('-level'))expect(actual.reads).toBe(0);
});
