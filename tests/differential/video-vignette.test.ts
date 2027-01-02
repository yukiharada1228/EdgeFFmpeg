import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {actorRun,cliRun,graphRun,linearPlan,media,pattern,rejection,streamRun,testsrc,timed} from '../helpers/video-filter-paths.js';
/** Every executable member of the vf_vignette.c pix_fmts list. */
const formats=['yuv444p','yuv422p','yuv420p','rgb24','bgr24','gray'] as const;
/** Frame-invariant configurations (dither=0, expressions of w and h only): forward and backward maps, the angle clip
 * (negative, above PI/2, NaN), centres outside the frame (zero factors, infinite backward factors), aspect rationals through
 * sscanf, integral and d2q expression values and zero, eval=frame, the NaN switch to per-frame evaluation and positionals. */
const invariant=[
 'vignette=dither=0',
 'vignette=PI/3:dither=0',
 'vignette=a=PI/2:x0=w/3:y0=h/5:mode=backward:dither=0',
 'vignette=dither=0:aspect=16/9',
 'vignette=dither=0:aspect=0.5:mode=1',
 'vignette=a=1:dither=0:eval=frame',
 'vignette=a=0/0:dither=0',
 'vignette=a=PI/2:mode=backward:dither=0:x0=-100',
 'vignette=angle=2:x0=0:y0=h:dither=0',
 'vignette=a=-1:dither=0:mode=backward',
 'vignette=x0=w*2:y0=-h:dither=0:mode=backward:a=PI/2',
 'vignette=aspect=1.37:dither=0:a=1.2',
 'vignette=aspect=0:dither=0',
 'vignette=aspect=3/7:dither=0:mode=forward:eval=init',
 'vignette=PI/4:w/4:h*3/4:1:0:0',
 'vignette=a=hypot(w\\,h)/100:x0=sin(w):y0=cos(h)*h:dither=0',
] as const;
/** Configurations that carry state from frame to frame: the dither sequence, per-frame n/t/pts/tb evaluation, the NaN switch
 * of eval=init expressions that read n or pts, and expression registers. */
const stateful=[
 'vignette',
 'vignette=mode=backward:a=PI/2',
 'vignette=angle=PI/8+n/10:eval=frame',
 'vignette=x0=w/2+n*2:y0=h/2-t*3:eval=frame:dither=0',
 'vignette=a=PI/5+0*pts',
 'vignette=a=tb*3:x0=w*t',
 'vignette=a=random(0)*PI/2:eval=frame',
 'vignette=a=st(0\\,ld(0)+0.3):eval=frame:dither=0',
 'vignette=angle=if(lt(n\\,2)\\,PI/4\\,PI/8)',
] as const;
it('matches native vignette on every executable format, size and frame-invariant configuration on the linear plan',()=>{
 referencePixelArithmetic();let count=0;
 for(const format of formats)for(const [width,height]of [[7,5],[6,4],[33,17]] as const){
  const input=pattern(pixelLayout(format,width,height).bytes*2,width+height);
  for(const description of invariant){
   const {actual,native,pixelFormat}=linearPlan(format,width,height,input,2,description),label=`${format}/${width}x${height}/${description}`;
   expect(pixelFormat,label).toBe(format);expect(actual,label).toEqual(native);count++;
  }
 }
 for(const [format,width,height,description]of [['yuv420p',64,48,'vignette=dither=0'],['rgb24',40,30,'vignette=a=PI/2:mode=backward:dither=0'],['gray',32,24,'vignette=dither=0:aspect=2'],['yuv422p',48,20,'vignette=a=PI/3:x0=0:y0=0:dither=0']] as const){
  const input=testsrc(format,width,height,2),{actual,native}=linearPlan(format,width,height,input,2,description);
  expect(actual,`testsrc ${format}/${width}x${height}/${description}`).toEqual(native);count++;
 }
 expect(count).toBe(6*3*invariant.length+4);
},300000);
it('matches native vignette CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['rgb24',5,3],['gray',6,4],['rgba',4,4],['nv12',6,4],['yuv420p',9,7]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width*height);
  for(const description of ['vignette=dither=0','vignette=a=PI/2:mode=backward:dither=0, hflip','vflip,vignette=dither=0:aspect=4/3'])for(const container of ['rawvideo','framecrc']){
   const run=await cliRun(media(),'media',{format,width,height,data},description,container),label=`${format}/${description}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(7*3*2);
},180000);
it('matches native vignette filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',6,4],['yuv444p',5,3],['rgb24',5,3]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width+7);
  for(const graph of ['[0:v]split[a][b];[a]vignette=dither=0[left];[b]vignette=a=PI/2:mode=backward:dither=0,hflip[right]','[0:v]vignette=dither=0:x0=0,split[left][right]'])for(const container of ['rawvideo','framecrc']){
   const run=await graphRun({format,width,height,data},graph,container),label=`${format}/${graph}/${container}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);
   for(const [index,output]of run.outputs.entries()){expect(output.committed,`${label}/${index}`).toBe(true);expect(output.actual,`${label}/${index}`).toEqual(output.native);}count++;
  }
 }
 expect(count).toBe(12);
},120000);
it('matches native vignette on the stream path through replay execution',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,target]of [['yuv444p',null],['yuv420p','rgb24'],['gray','gray']] as const){
  const data=pattern(pixelLayout(format,5,3).bytes*3,format.length);
  for(const graph of ['[in]vignette=dither=0[out]','[in]split[x][y];[x]vignette=dither=0[l];[y]vignette=mode=backward:a=1:dither=0,hflip[r];[l][r]hstack[out]']){
   const run=await streamRun({format,width:5,height:3,data},3,graph,target);
   expect(run.actual,`${format}/${target}/${graph}`).toEqual(run.native);expect(run.stamps).toEqual([0n,1n,2n]);count++;
  }
 }
 expect(count).toBe(6);
},120000);
it('matches native dithered and per-frame vignette through activation actors, with framemd5',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['rgb24',6,4],['gray',9,6],['yuv422p',8,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*5,width+height);
  for(const description of stateful){
   const run=await actorRun({format,width,height,data},5,description),label=`${format}/${width}x${height}/${description}`;
   expect(run.actual,label).toEqual(run.native);expect(run.md5,label).toEqual(run.nativeMd5);count++;
  }
 }
 const clip=testsrc('yuv420p',32,24,6),run=await actorRun({format:'yuv420p',width:32,height:24,data:clip},6,'vignette=angle=PI/3-n/20:eval=frame',25);
 expect(run.actual).toEqual(run.native);expect(run.md5).toEqual(run.nativeMd5);count++;
 // setsar (an actor-only operator) gives the input link a non-square sample aspect ratio, which config_props divides by aspect.
 for(const [format,width,height]of [['yuv420p',9,7],['rgb24',8,6]] as const)for(const description of ['setsar=2/1,vignette=dither=0','setsar=1/3,vignette=aspect=2:a=1','setsar=5/4,vignette=aspect=0:mode=backward','setsar=3/4,vignette=aspect=3/4']){
  const data=pattern(pixelLayout(format,width,height).bytes*3,width),sar=await actorRun({format,width,height,data},3,description),label=`${format}/${description}`;
  expect(sar.actual,label).toEqual(sar.native);expect(sar.md5,label).toEqual(sar.nativeMd5);count++;
 }
 expect(count).toBe(4*stateful.length+1+8);
},180000);
it('matches native vignette through the timed backend on both schedulers in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [format,width,height]of [['yuv420p',7,5],['rgb24',6,4]] as const){
  const data=pattern(pixelLayout(format,width,height).bytes*4,width*31);
  for(const description of [stateful[0],stateful[2],stateful[3],'vignette=aspect=1/2','vignette=dither=0,hflip'])for(const container of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
   const run=await cliRun(timed(scheduler),'timed',{format,width,height,data},description,container),label=`${format}/${description}/${container}/${scheduler}`;
   expect(run.exitCode,label+run.diagnostics).toBe(0);expect(run.actual,label).toEqual(run.native);expect(run.committed,label).toBe(true);count++;
  }
 }
 expect(count).toBe(2*5*2*2);
},240000);
it('fails like native for invalid vignette options and refuses unsupported forms before opening any output on every path',async()=>{
 let count=0;
 const failing:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp,boolean?])[]=[
  ['linear',['-vf','vignette=angle=foo(','-f','rawvideo','OUT0'],media(),/Unable to parse expression for 'angle'/],
  ['linear-chain',['-vf','hflip,vignette=mode=2','-f','framecrc','OUT0'],media(),/mode/],
  ['graph',['-filter_complex','[0:v]split[a][b];[a]vignette=aspect=-1[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media(),/aspect/],
  ['stream',['-filter_complex','[0:v]vignette=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media(),/foo/,true],
  ['actor',['-vf','vignette=dither=2','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer'),/dither/],
  ['timed',['-vf','vignette=a=1:x0=w/2+','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull'),/Unable to parse expression for 'x0'/],
 ];
 for(const [path,args,backend,message,two]of failing){
  const run=await rejection(backend,args,two);
  expect(run.nativeStatus,path).not.toBe(0);expect(run.nativeBytes,path).toEqual([0,0]);
  expect(run.exitCode,path).not.toBe(0);if(/Unable to parse expression/.test(String(message)))expect(run.exitCode,path).toBe(run.nativeStatus);expect(run.opened,path).toBe(0);expect(run.diagnostics,path).toMatch(message);count++;
 }
 // Native accepts these; they are refused explicitly: the dither sequence and per-frame state on the stateless scoped paths,
 // the input frame rate r, enable= timelines and generic options.
 const refused:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp])[]=[
  ['linear-dither',['-vf','vignette','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
  ['graph-n',['-filter_complex','[0:v]vignette=a=n/10:eval=frame:dither=0[x]','-map','[x]','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
  ['rate',['-vf','vignette=a=PI/r','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/frame rate/],
  ['enable',['-vf','vignette=enable=1','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('producer'),/timeline/],
  ['generic',['-vf','vignette=threads=2','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/generic option threads/],
 ];
 for(const [label,args,backend,message]of refused){
  const run=await rejection(backend,args);
  expect(run.nativeStatus,label+run.nativeStderr).toBe(0);expect(run.exitCode,label).not.toBe(0);expect(run.opened,label).toBe(0);expect(run.diagnostics,label).toMatch(message);count++;
 }
 expect(count).toBe(11);
},120000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('vignette=dither=0:a=1',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',argb:'rgb24',rgba:'rgb24',abgr:'rgb24',bgra:'rgb24',yuva420p:'yuv420p',gbrp:'rgb24',yuvj420p:'yuv420p',yuvj422p:'yuv422p',yuvj444p:'rgb24'});
 expect(outcome.refused).toEqual({});
 expect(outcome.checks).toBe(73);
},180000);
