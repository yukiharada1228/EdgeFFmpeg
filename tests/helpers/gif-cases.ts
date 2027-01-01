import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {buildGif,indexPattern} from './gif-fixtures.js';
import type {GifFixtureFrame} from './gif-fixtures.js';
export const gifPalette=Array.from({length:16},(_,i)=>[(i*16)&255,255-i*16,(i*53)&255] as const);
const f=(w:number,h:number,salt=0,colors=16)=>indexPattern(w,h,colors,salt);
const base:readonly GifFixtureFrame[]=[{width:9,height:7,indices:f(9,7),gce:{delay:10}},{left:2,top:1,width:4,height:3,indices:f(4,3,1),gce:{delay:20,transparent:3,disposal:2}}];
/** Variable delays over more than max_ts_probe packets exercise the r_frame_rate estimate. */
const manyFrames=(count:number,delay:(index:number)=>number):GifFixtureFrame[]=>Array.from({length:count},(_,i)=>({left:i%3,top:i%2,width:5,height:4,indices:f(5,4,i),gce:{delay:delay(i),disposal:i%4}}));
/** Hand-crafted GIFs covering transparency, disposal 0-3, interlace, palettes, truncation and malformed blocks. */
export function handCraftedGifs():Map<string,Uint8Array>{
 const cases=new Map<string,Uint8Array>();
 const add=(name:string,data:Uint8Array)=>cases.set(name,data);
 add('disposal',buildGif({width:9,height:7,globalPalette:gifPalette,background:4,frames:[
  {width:9,height:7,indices:f(9,7),gce:{delay:10}},
  {left:2,top:1,width:4,height:3,indices:f(4,3,1),gce:{delay:20,transparent:3,disposal:2}},
  {left:1,top:2,width:5,height:4,indices:f(5,4,2),gce:{delay:5,disposal:3}},
  {left:0,top:0,width:3,height:3,indices:f(3,3,3),gce:{delay:0,transparent:1,disposal:1}},
  {left:4,top:3,width:5,height:4,indices:f(5,4,4),gce:{delay:7,disposal:3,transparent:0}},
  {left:3,top:0,width:6,height:7,indices:f(6,7,5),gce:{delay:3,disposal:2}},
  {left:0,top:4,width:9,height:3,indices:f(9,3,6),gce:{delay:12,disposal:6}},
  {left:1,top:1,width:2,height:2,indices:f(2,2,7),gce:{delay:9}}]}));
 add('transparent-first',buildGif({width:6,height:5,globalPalette:gifPalette,background:9,frames:[{width:4,height:3,left:1,top:1,indices:f(4,3),gce:{transparent:2,delay:4}},{width:6,height:5,indices:f(6,5,1),gce:{transparent:5,delay:4,disposal:2}},{width:2,height:2,left:4,top:3,indices:f(2,2,2),gce:{delay:4}}]}));
 add('interlace',buildGif({width:5,height:11,globalPalette:gifPalette,frames:[{width:5,height:11,interlace:true,indices:f(5,11)},{width:3,height:6,left:1,top:2,interlace:true,indices:f(3,6,1),gce:{delay:6}},{width:4,height:1,top:9,interlace:true,indices:f(4,1,2),gce:{delay:6}}]}));
 add('interlace-tall',buildGif({width:3,height:23,globalPalette:gifPalette,frames:[{width:3,height:23,interlace:true,indices:f(3,23),gce:{delay:2}},{width:3,height:2,top:20,interlace:true,indices:f(3,2,3),gce:{delay:2}}]}));
 add('local-palette',buildGif({width:6,height:6,background:5,frames:[{width:6,height:6,localPalette:gifPalette.slice(0,8),indices:f(6,6,0,8),gce:{transparent:2,delay:7}},{width:3,height:3,left:3,top:3,localPalette:gifPalette.slice(8),indices:f(3,3,1,8),gce:{delay:7}},{width:2,height:2,left:0,top:0,indices:f(2,2,2,8),localPalette:[[1,2,3],[250,240,230]],minCodeSize:3,gce:{delay:7}}]}));
 add('mixed-palette',buildGif({width:7,height:5,globalPalette:gifPalette.slice(0,4),background:3,frames:[{width:7,height:5,indices:f(7,5,0,4),gce:{delay:11}},{width:7,height:5,localPalette:gifPalette,indices:f(7,5,1,16),gce:{delay:11,transparent:0}},{width:3,height:3,left:2,top:1,indices:f(3,3,2,16),minCodeSize:4,gce:{delay:11}}]}));
 // Literal indices at or above the clear code: malformed streams Native still renders partially.
 add('code-collision',buildGif({width:6,height:5,globalPalette:gifPalette,frames:[{width:6,height:5,indices:f(6,5,0,4),gce:{delay:5}},{width:4,height:3,left:1,top:1,indices:f(4,3,1,8),minCodeSize:2,gce:{delay:5}},{width:3,height:3,indices:f(3,3,2,16),minCodeSize:3,gce:{delay:5}}]}));
 add('gif87a-no-gce',buildGif({width:9,height:7,version:'87a',globalPalette:gifPalette,frames:[{width:9,height:7,indices:f(9,7)},{width:4,height:3,left:1,top:1,indices:f(4,3,2)}]}));
 add('trailing-comment',(()=>{const g=buildGif({width:9,height:7,globalPalette:gifPalette,frames:base,trailer:false});return Uint8Array.from([...g,0x21,0xfe,3,65,66,67,0,0x3b]);})());
 add('aspect-comment',buildGif({width:9,height:7,globalPalette:gifPalette,aspect:33,comment:'hello gif',frames:base}));
 add('loop-twice',buildGif({width:9,height:7,globalPalette:gifPalette,loop:2,frames:base}));
 add('loop-forever',buildGif({width:9,height:7,globalPalette:gifPalette,loop:0,frames:base}));
 add('zero-delay',buildGif({width:9,height:7,globalPalette:gifPalette,frames:[{...base[0]!,gce:{delay:0}},{...base[1]!,gce:{delay:0}},{...base[0]!,gce:{delay:0,disposal:2}}]}));
 add('overhang',buildGif({width:9,height:7,globalPalette:gifPalette,frames:[base[0]!,{left:6,top:5,width:5,height:4,indices:f(5,4,4),gce:{delay:10}},{left:0,top:0,width:12,height:9,indices:f(12,9,5),gce:{delay:10}},{left:2,top:2,width:0,height:0,declaredWidth:0,declaredHeight:0,indices:[],gce:{delay:10}}]}));
 add('zero-size-image',buildGif({width:5,height:4,globalPalette:gifPalette,frames:[{width:5,height:4,indices:f(5,4)},{width:5,height:4,declaredWidth:0,declaredHeight:0,indices:f(5,4,1),gce:{delay:3}}]}));
 add('truncated-lzw',buildGif({width:9,height:7,globalPalette:gifPalette,frames:[base[0]!,{...base[1]!,truncateLzw:3}],trailer:false}));
 add('truncated-file',buildGif({width:9,height:7,globalPalette:gifPalette,frames:base}).subarray(0,100));
 add('no-palette',buildGif({width:9,height:7,frames:base}));
 add('bad-code-size',buildGif({width:9,height:7,globalPalette:gifPalette,frames:[base[0]!,{...base[1]!,minCodeSize:12},{...base[0]!,left:0,gce:{delay:4}}]}));
 add('left-outside',buildGif({width:9,height:7,globalPalette:gifPalette,frames:[base[0]!,{left:9,top:0,width:2,height:2,indices:f(2,2),gce:{delay:5}},{left:0,top:7,width:2,height:2,indices:f(2,2),gce:{delay:5}},{left:1,top:1,width:2,height:2,indices:f(2,2,3),gce:{delay:5}}]}));
 add('odd-gce',buildGif({width:6,height:4,globalPalette:gifPalette,frames:[{width:6,height:4,indices:f(6,4),gce:{delay:8,blockSize:5}},{width:3,height:2,indices:f(3,2,1),gce:{delay:9,transparent:2}}]}));
 add('garbage-block',buildGif({width:6,height:4,globalPalette:gifPalette,frames:[{width:6,height:4,indices:f(6,4),gce:{delay:5}},{width:3,height:2,indices:f(3,2,1),gce:{delay:5},prefix:[0x99]}]}));
 add('app-extensions',buildGif({width:6,height:4,globalPalette:gifPalette,loop:3,frames:[{width:6,height:4,indices:f(6,4),gce:{delay:5},prefix:[0x21,0xff,11,...[...'XMP DataXMP'].map(c=>c.charCodeAt(0)),2,7,7,0,0x21,0x01,12,...new Array(12).fill(1),0]},{width:3,height:2,indices:f(3,2,1),gce:{delay:6}}]}));
 add('many-frames-regular',buildGif({width:7,height:5,globalPalette:gifPalette,frames:manyFrames(60,()=>4)}));
 add('many-frames-variable',buildGif({width:7,height:5,globalPalette:gifPalette,frames:manyFrames(70,i=>[3,5,4,6,3][i%5]!)}));
 add('many-frames-shift',buildGif({width:7,height:5,globalPalette:gifPalette,frames:manyFrames(64,i=>i<44?10:7)}));
 add('slow-frames',buildGif({width:7,height:5,globalPalette:gifPalette,frames:manyFrames(12,i=>[70,25,110,40][i%4]!)}));
 add('big-delays',buildGif({width:4,height:3,globalPalette:gifPalette,frames:manyFrames(3,i=>[300,1,65535][i]!).map(frame=>({...frame,left:0,top:0,width:4,height:3,indices:f(4,3,1)}))}));
 const concatenated=Uint8Array.from([...cases.get('gif87a-no-gce')!,...buildGif({width:9,height:7,globalPalette:gifPalette.slice().reverse(),frames:base})]);
 add('concatenated',concatenated);
 add('concatenated-resized-header',Uint8Array.from([...buildGif({width:9,height:7,globalPalette:gifPalette,frames:base}),...buildGif({width:9,height:7,globalPalette:gifPalette.slice(3),aspect:60,frames:base})]));
 add('leading-garbage',Uint8Array.from([1,2,3,0x47,0x49,9,...buildGif({width:6,height:4,globalPalette:gifPalette,frames:[{width:6,height:4,indices:f(6,4),gce:{delay:5}},{width:2,height:2,indices:f(2,2,1),gce:{delay:5}}]})]));
 return cases;
}
/** Native-encoded fixtures (pinned reference gif encoder): real LZW streams, sub-rectangles and transparency optimization. */
export function nativeEncodedGifs(ffmpeg=resolve('.build/reference/ffmpeg')):Map<string,Uint8Array>{
 const root=mkdtempSync(join(tmpdir(),'edge-gif-native-')),cases=new Map<string,Uint8Array>();
 try{
  const make=(name:string,args:readonly string[])=>{const file=join(root,name+'.gif');execFileSync(ffmpeg,['-nostdin','-v','error','-y',...args,file],{timeout:20000});cases.set(name,readFileSync(file));};
  make('testsrc',['-f','lavfi','-i','testsrc=size=32x24:rate=10','-frames:v','7']);
  make('testsrc2-palette',['-f','lavfi','-i','testsrc2=size=40x30:rate=12.5:duration=0.72','-vf','split[a][b];[a]palettegen=max_colors=32[p];[b][p]paletteuse=dither=bayer']);
  make('transdiff-off',['-f','lavfi','-i','testsrc=size=24x18:rate=8','-frames:v','5','-gifflags','-transdiff']);
  make('offsetting-off',['-f','lavfi','-i','testsrc=size=24x18:rate=8','-frames:v','5','-gifflags','-offsetting']);
  make('vfr',['-f','lavfi','-i',"testsrc=size=16x12:rate=10,setpts='N*4+if(gte(N,2),5,0)+if(gte(N,4),13,0)'",'-frames:v','6','-fps_mode','passthrough']);
  make('loop-3',['-f','lavfi','-i','testsrc=size=16x12:rate=5','-frames:v','3','-loop','3']);
  make('long',['-f','lavfi','-i','testsrc=size=20x16:rate=25','-frames:v','80']);
  make('gray',['-f','lavfi','-i','testsrc=size=16x12:rate=10,format=gray','-frames:v','4']);
  make('pal8-odd',['-f','lavfi','-i','color=c=red@0.5:size=13x7:rate=3:duration=1,format=rgba,split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse']);
 }finally{rmSync(root,{recursive:true,force:true});}
 return cases;
}
