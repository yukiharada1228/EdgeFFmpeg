import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {actorRun,cliRun,graphRun,linearPlan,media,pattern,rejection,streamRun,testsrc,timed} from '../helpers/video-filter-paths.js';
/** Every executable member of the vf_noise.c query_formats list (planar, first component depth a multiple of 8). */
const formats=['yuv420p','yuv422p','yuv444p','nv12','nv21','yuva420p','gbrp'] as const;
/** Native slices rows across threads; rows are independent (averaged noise forces one job only above 4096 rows), but the
 * reference is pinned to one filter thread. */
const single=['-filter_threads','1'];
/** Frame-invariant configurations (no temporal or averaged component): Gaussian, uniform and pattern tables, per-component
 * strengths and flags, all_* overrides, the ignored per-component seeds, flag arithmetic and positional values. */
const invariant=[
 'noise',
 'noise=alls=20',
 'noise=alls=100:all_seed=77',
 'noise=c0s=30:c0f=u',
 'noise=c0s=30:c0f=u+p:c1s=10:c1f=p',
 'noise=c2_strength=50:c2_flags=p:c1_strength=1',
 'noise=c3s=40:c0s=3',
 'noise=allf=p:alls=64:all_seed=0',
 'noise=12345:40:16',
 'noise=alls=7:c1s=90:c1_seed=5:c0_seed=9',
 'noise=alls=33:allf=u+p:all_seed=2147483647',
 'noise=c0_flags=u:c0_flags=+p:c0s=25',
 'noise=c1s=55:c1f=1+16',
] as const;
/** Configurations whose output depends on earlier frames: temporal shifts, averaged shift pointers and both. */
const stateful=['noise=alls=20:allf=t','noise=alls=30:allf=a','noise=alls=25:allf=t+a:all_seed=3','noise=c0s=40:c0f=u+t:c1s=20:c1f=a+p','noise=alls=60:allf=a+u+p','noise=c2s=90:c2f=t+p:c0s=5'] as const;
it('matches native noise on every executable format, size and frame-invariant configuration on the linear plan',()=>{
 referencePixelArithmetic();let count=0;
 for(const format of formats)for(const [width,height]of [[7,5],[6,4],[33,17]] as const){
  const input=pattern(pixelLayout(format,width,height).bytes*2,width+height);
  for(const description of invariant){
   const {actual,native,pixelFormat}=linearPlan(format,width,height,input,2,description,single),label=`${format}/${width}x${height}/${description}`;
   expect(pixelFormat,label).toBe(format);expect(actual,label).toEqual(native);count++;
  }
 }
 // testsrc fixtures, and rows wider than MAX_RES (4096 bytes) that noise() splits into several line_noise calls.
 for(const [format,width,height,description]of [['yuv420p',64,48,'noise=alls=40'],['yuv444p',40,30,'noise=c0s=80:c0f=u+p'],['gbrp',32,24,'noise=alls=15:allf=p'],['yuv422p',4500,2,'noise=alls=60:allf=u'],['nv12',4200,2,'noise=alls=35:allf=p']] as const){
  const input=testsrc(format,width,height,2),{actual,native}=linearPlan(format,width,height,input,2,description,single);
  expect(actual,`testsrc ${format}/${width}x${height}/${description}`).toEqual(native);count++;
 }
 expect(count).toBe(7*3*invariant.length+5);
},300000);
it('matches native noise CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['yuva420p',6,4],['rgb24',5,3],['gbrp',5,3],['nv21',6,4],['bgr24',4,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width*height);
  for(const description of ['noise=alls=20','noise=c0s=30:c0f=u+p, hflip','vflip,noise=alls=50:allf=p:all_seed=11'])for(const container of ['rawvideo','framecrc']){
   const run=await cliRun(media(),'media',{format,width,height,data},description,container,single),label=`${format}/${description}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(7*3*2);
},180000);
it('matches native noise filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',6,4],['yuv444p',5,3],['gbrp',5,3]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width+7);
  for(const graph of ['[0:v]split[a][b];[a]noise=alls=20[left];[b]noise=c0s=60:c0f=u,hflip[right]','[0:v]noise=alls=40:allf=p,split[left][right]'])for(const container of ['rawvideo','framecrc']){
   const run=await graphRun({format,width,height,data},graph,container,single),label=`${format}/${graph}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);
   for(const [index,output]of run.outputs.entries()){expect(output.committed,`${label}/${index}`).toBe(true);expect(output.actual,`${label}/${index}`).toEqual(output.native);}count++;
  }
 }
 expect(count).toBe(12);
},120000);
it('matches native noise on the stream path through replay execution',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,target]of [['yuv444p',null],['yuv420p','rgb24'],['gbrp','gbrp']] as const){
  const data=pattern(pixelLayout(format,5,3).bytes*3,format.length);
  for(const graph of ['[in]noise=alls=30[out]','[in]split[x][y];[x]noise=alls=10[l];[y]noise=c0s=70:c0f=u+p,hflip[r];[l][r]hstack[out]']){
   const run=await streamRun({format,width:5,height:3,data},3,graph,target,single);
   expect(run.actual,`${format}/${target}/${graph}`).toEqual(run.native);expect(run.stamps).toEqual([0n,1n,2n]);count++;
  }
 }
 expect(count).toBe(6);
},120000);
it('matches native stateful noise (temporal and averaged) through activation actors, with framemd5',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['gbrp',6,4],['yuva420p',9,6],['nv12',8,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*5,width+height);
  for(const description of [...stateful,invariant[1]]){
   const run=await actorRun({format,width,height,data},5,description,2,single),label=`${format}/${width}x${height}/${description}`;
   expect(run.actual,label).toEqual(run.native);expect(run.md5,label).toEqual(run.nativeMd5);count++;
  }
 }
 // A testsrc fixture across more frames than the averaged shift pointers settle in.
 const clip=testsrc('yuv420p',32,24,8),run=await actorRun({format:'yuv420p',width:32,height:24,data:clip},8,'noise=alls=40:allf=a+t',25,single);
 expect(run.actual).toEqual(run.native);expect(run.md5).toEqual(run.nativeMd5);count++;
 expect(count).toBe(4*(stateful.length+1)+1);
},180000);
it('matches native noise through the timed backend on both schedulers in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['yuv422p',6,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*4,width*31);
  for(const description of [stateful[0],stateful[1],stateful[2],'noise=alls=20,hflip'])for(const container of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
   const run=await cliRun(timed(scheduler),'timed',{format,width,height,data},description,container,single),label=`${format}/${description}/${container}/${scheduler}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(2*4*2*2);
},240000);
it('fails like native for invalid noise options and refuses unsupported forms before opening any output on every path',async()=>{
 let count=0;
 const failing:readonly (readonly [string,readonly string[],ExecutionBackend,boolean?])[]=[
  ['linear',['-vf','noise=alls=101','-f','rawvideo','OUT0'],media()],
  ['linear-chain',['-vf','hflip,noise=allf=z','-f','framecrc','OUT0'],media()],
  ['graph',['-filter_complex','[0:v]split[a][b];[a]noise=c0_seed=-2[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media()],
  ['stream',['-filter_complex','[0:v]noise=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media(),true],
  ['actor',['-vf','noise=alls=abc','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
  ['timed',['-vf','noise=c3f=t+q','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
 ];
 for(const [path,args,backend,two]of failing){
  const run=await rejection(backend,args,two);
  expect(run.nativeStatus,path).not.toBe(0);expect(run.nativeBytes,path).toEqual([0,0]);
  expect(run.exitCode,path).not.toBe(0);expect(run.opened,path).toBe(0);expect(run.diagnostics,path).toMatch(/noise|Invalid|option|range/i);count++;
 }
 // Native accepts these; they are refused explicitly: frame-to-frame state on the stateless scoped paths, enable= timelines,
 // and generic options.
 const refused:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp])[]=[
  ['linear-temporal',['-vf','noise=alls=20:allf=t','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
  ['graph-averaged',['-filter_complex','[0:v]noise=c0s=20:c0f=a[x]','-map','[x]','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
  ['enable',['-vf','noise=alls=10:enable=1','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('producer'),/timeline/],
  ['generic',['-vf','noise=alls=10:threads=2','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/generic option threads/],
 ];
 for(const [label,args,backend,message]of refused){
  const run=await rejection(backend,args);
  expect(run.nativeStatus,label+run.nativeStderr).toBe(0);expect(run.exitCode,label).not.toBe(0);expect(run.opened,label).toBe(0);expect(run.diagnostics,label).toMatch(message);count++;
 }
 expect(count).toBe(10);
},120000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('noise=alls=25:allf=p',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',nv12:'nv12',nv21:'nv21',yuva420p:'yuva420p',gbrp:'gbrp',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
 expect(outcome.refused).toEqual({gray:'yuvj444p',argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap'});
 expect(outcome.checks).toBe(93);
},180000);
