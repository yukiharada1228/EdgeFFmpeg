import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {actorRun,cliRun,graphRun,linearPlan,media,pattern,rejection,streamRun,testsrc,timed} from '../helpers/video-filter-paths.js';
/** Every executable member of the vf_deband.c pix_fmts list, and of cpix_fmts for coupling. */
const formats=['gray','yuv444p','yuv422p','yuv420p','yuva420p','gbrp'] as const;
const couplingFormats=['yuv444p','gbrp'] as const;
/** Native slices rows across threads; every output pixel reads only the input frame, but the reference is pinned to one thread. */
const single=['-filter_threads','1'];
/** Thresholds per plane, positive and negative ranges (negative: a fixed distance), fixed and random directions, blur on
 * and off, aliases and positional values. */
const descriptions=[
 'deband',
 'deband=1thr=0.1:2thr=0.2:3thr=0.3:4thr=0.5',
 'deband=range=8:1thr=0.15',
 'deband=r=-3:d=-1.2:1thr=0.5:2thr=0.5:3thr=0.5',
 'deband=blur=0:1thr=0.4:2thr=0.4:3thr=0.4',
 'deband=b=false:range=-6:direction=0.7',
 'deband=range=40:direction=-6.2831853:1thr=0.25',
 'deband=0.2:0.1:0.3:0.05:5:3:1:0',
 'deband=range=0:1thr=0.5',
 'deband=1thr=0.00003:range=-1',
 'deband=range=-2147483648:1thr=0.5:2thr=0.5',
 'deband=range=2147483647:direction=1e-3:1thr=0.3',
] as const;
const coupled=['deband=coupling=1','deband=c=1:blur=0:1thr=0.3:2thr=0.4:3thr=0.5:r=4','deband=coupling=1:range=-5:direction=-2:1thr=0.5:2thr=0.5:3thr=0.5'] as const;
it('matches native deband on every executable format, size and option spread on the linear plan',()=>{
 referencePixelArithmetic();let count=0;
 for(const format of formats)for(const [width,height]of [[7,5],[6,4],[33,17]] as const){
  const input=pattern(pixelLayout(format,width,height).bytes*2,width+height);
  for(const description of descriptions){
   const {actual,native,pixelFormat}=linearPlan(format,width,height,input,2,description,single),label=`${format}/${width}x${height}/${description}`;
   expect(pixelFormat,label).toBe(format);expect(actual,label).toEqual(native);count++;
  }
 }
 for(const format of couplingFormats)for(const [width,height]of [[7,5],[33,17]] as const){
  const input=pattern(pixelLayout(format,width,height).bytes*2,width*height);
  for(const description of coupled){
   const {actual,native}=linearPlan(format,width,height,input,2,description,single);expect(actual,`${format}/${width}x${height}/${description}`).toEqual(native);count++;
  }
 }
 // testsrc fixtures, one large enough for the random offsets to reach the far edges of a 720p frame.
 for(const [format,width,height,description]of [['yuv420p',64,48,'deband=range=6:1thr=0.2:2thr=0.2:3thr=0.2'],['gbrp',40,30,'deband=coupling=1:1thr=0.3:2thr=0.3:3thr=0.3'],['gray',48,32,'deband=blur=0:range=-2:1thr=0.5'],['yuv420p',1280,720,'deband=range=24:1thr=0.1:2thr=0.1:3thr=0.1']] as const){
  const input=testsrc(format,width,height,1),{actual,native}=linearPlan(format,width,height,input,1,description,single);
  expect(actual,`testsrc ${format}/${width}x${height}/${description}`).toEqual(native);count++;
 }
 expect(count).toBe(6*3*descriptions.length+2*2*coupled.length+4);
},300000);
it('matches native deband CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['gray',6,4],['rgb24',5,3],['nv12',6,4],['yuva420p',6,4],['bgr24',4,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width*height);
  for(const description of ['deband=1thr=0.3:2thr=0.3:3thr=0.3','deband=blur=0:range=-2:1thr=0.5, hflip','vflip,format=yuv444p,deband=coupling=1:1thr=0.4:2thr=0.4:3thr=0.4'])for(const container of ['rawvideo','framecrc']){
   const run=await cliRun(media(),'media',{format,width,height,data},description,container,single),label=`${format}/${description}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(7*3*2);
},180000);
it('matches native deband filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',6,4],['yuv444p',5,3],['gbrp',5,3]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width+7);
  for(const graph of ['[0:v]split[a][b];[a]deband=1thr=0.3:2thr=0.3:3thr=0.3[left];[b]deband=blur=0:range=-3:1thr=0.5,hflip[right]','[0:v]deband=coupling=1:1thr=0.5:2thr=0.5:3thr=0.5,split[left][right]'])for(const container of ['rawvideo','framecrc']){
   const run=await graphRun({format,width,height,data},graph,container,single),label=`${format}/${graph}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);
   for(const [index,output]of run.outputs.entries()){expect(output.committed,`${label}/${index}`).toBe(true);expect(output.actual,`${label}/${index}`).toEqual(output.native);}count++;
  }
 }
 expect(count).toBe(12);
},120000);
it('matches native deband on the stream path through replay execution',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,target]of [['yuv444p',null],['yuv420p','rgb24'],['gray','gray']] as const){
  const data=pattern(pixelLayout(format,5,3).bytes*3,format.length);
  for(const graph of ['[in]deband=1thr=0.4:2thr=0.4:3thr=0.4[out]','[in]split[x][y];[x]deband[l];[y]deband=blur=0:r=-2:1thr=0.5,hflip[r];[l][r]hstack[out]']){
   const run=await streamRun({format,width:5,height:3,data},3,graph,target,single);
   expect(run.actual,`${format}/${target}/${graph}`).toEqual(run.native);expect(run.stamps).toEqual([0n,1n,2n]);count++;
  }
 }
 expect(count).toBe(6);
},120000);
it('matches native deband through activation actors, with framemd5',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv444p',7,5],['gbrp',6,4],['yuv444p',9,6]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*4,width+height);
  for(const description of [descriptions[1],descriptions[3],descriptions[5],coupled[1]]){
   const run=await actorRun({format,width,height,data},4,description,2,single),label=`${format}/${width}x${height}/${description}`;
   expect(run.actual,label).toEqual(run.native);expect(run.md5,label).toEqual(run.nativeMd5);count++;
  }
 }
 expect(count).toBe(12);
},180000);
it('matches native deband through the timed backend on both schedulers in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['yuv444p',6,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width*31);
  for(const description of [descriptions[1],descriptions[4],'deband=coupling=1:1thr=0.5:2thr=0.5:3thr=0.5,hflip'])for(const container of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
   const run=await cliRun(timed(scheduler),'timed',{format,width,height,data},description,container,single),label=`${format}/${description}/${container}/${scheduler}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(2*3*2*2);
},240000);
it('fails like native for invalid deband options and refuses unsupported forms before opening any output on every path',async()=>{
 let count=0;
 const failing:readonly (readonly [string,readonly string[],ExecutionBackend,boolean?])[]=[
  ['linear',['-vf','deband=1thr=0.6','-f','rawvideo','OUT0'],media()],
  ['linear-chain',['-vf','hflip,deband=direction=7','-f','framecrc','OUT0'],media()],
  ['graph',['-filter_complex','[0:v]split[a][b];[a]deband=blur=2[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media()],
  ['stream',['-filter_complex','[0:v]deband=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media(),true],
  ['actor',['-vf','deband=range=1e10','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
  ['timed',['-vf','deband=3thr=abc','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
 ];
 for(const [path,args,backend,two]of failing){
  const run=await rejection(backend,args,two);
  expect(run.nativeStatus,path).not.toBe(0);expect(run.nativeBytes,path).toEqual([0,0]);
  expect(run.exitCode,path).not.toBe(0);expect(run.opened,path).toBe(0);expect(run.diagnostics,path).toMatch(/deband|Invalid|option|range/i);count++;
 }
 // Native accepts these; they are refused explicitly: enable= timelines and generic options.
 const refused:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp])[]=[
  ['enable',['-vf','deband=enable=1','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('producer'),/timeline/],
  ['generic',['-vf','deband=threads=2','-f','rawvideo','OUT0'],media(),/generic option threads/],
 ];
 for(const [label,args,backend,message]of refused){
  const run=await rejection(backend,args);
  expect(run.nativeStatus,label+run.nativeStderr).toBe(0);expect(run.exitCode,label).not.toBe(0);expect(run.opened,label).toBe(0);expect(run.diagnostics,label).toMatch(message);count++;
 }
 expect(count).toBe(8);
},120000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const plain=await nativeNegotiationOutcome('deband=1thr=0.2:2thr=0.2:3thr=0.2',negotiationSources,signal);
 expect(plain.matched).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'gbrp',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
 expect(plain.refused).toEqual({argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap'});
 expect(plain.checks).toBe(89);
 const coupling=await nativeNegotiationOutcome('deband=coupling=1:1thr=0.3:2thr=0.3:3thr=0.3',negotiationSources,signal);
 expect(coupling.matched).toEqual({yuv420p:'yuv444p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv444p',yuv444p:'yuv444p',nv12:'yuv444p',nv21:'yuv444p',gbrp:'gbrp',yuvj420p:'yuvj444p',yuvj422p:'yuvj444p',yuvj444p:'yuvj444p'});
 expect(coupling.refused).toEqual({gray:'yuvj444p',argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap',yuva420p:'yuva444p'});
 expect(coupling.checks).toBe(97);
},240000);
