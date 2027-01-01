// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_lut3d.c: the lut3d and haldclut filters (option table, interp_nearest,
// interp_trilinear, interp_tetrahedral, interp_pyramid, interp_prism, prelut_interp_1d_linear, apply_prelut, the
// DEFINE_INTERP_FUNC / DEFINE_INTERP_FUNC_PLANAR kernels, config_input, lut3d_init, update_clut_packed/planar,
// config_clut, update_apply_clut, FRAMESYNC_DEFINE_CLASS_EXT) and lut3d.h. The x86 assembly is not ported (the reference
// is darwin-arm64). See ../../NOTICE-LUT3D.
import {fma32} from '@edge-ffmpeg/swresample';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import type {FrameSyncOptions} from '../framesync-core.js';
import {filterIntegerOption,IntegerOptionRangeError} from '../activation/integer-option.js';
import {videoFilterFile} from '../filter-files.js';
import {VideoFilterInitError,VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions,VideoJoinContext,VideoShape,VideoSyncInstance} from './descriptor.js';
import {executableFormat} from './formats.js';
import {checkFrame,ownedCopy,ownedFrame} from './keying-common.js';
import type {OwnedFrame,PixelLayout} from './keying-common.js';
import {defaultFrameSyncOptions,frameSyncLayout} from './quality-metric.js';
import {filterBoolean} from './options.js';
import {Lut3dTable,identityLut3d,parseLut3dFile} from './lut-file.js';
export type Lut3dInterpolation='nearest'|'trilinear'|'tetrahedral'|'pyramid'|'prism';
export type Lut3dStep={readonly name:'lut3d';readonly file:string|null;readonly interpolation:Lut3dInterpolation;readonly table:Lut3dTable};
export type HaldclutStep={readonly name:'haldclut';readonly clut:'first'|'all';readonly interpolation:Lut3dInterpolation;readonly frameSync:FrameSyncOptions};
/** pix_fmts[] in declared order (native-endian names), shared by lut3d, haldclut and lut1d. */
export const lut3dPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));
/** The members with frame storage here: the six packed eight-bit layouts and gbrp. The padded, 16-bit, GBRAP, high
 * depth planar and float kernels are refused at plan time. */
export const lut3dExecutableFormats:readonly string[]=Object.freeze(lut3dPixelFormats.filter(executableFormat));
const interpolations:readonly Lut3dInterpolation[]=Object.freeze(['nearest','trilinear','tetrahedral','pyramid','prism']);
/** ff_fill_rgba_map byte offsets of the packed layouts (R, G, B, A). */
export const packedRgbaMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
const native=(message:string,exitCode=234)=>new VideoFilterInitError(message,exitCode);
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** An AV_OPT_TYPE_INT option with named constants: out of range is ERANGE, anything unparsable EINVAL (opt.c messages). */
export function lutIntegerOption(filter:string,key:string,value:string,range:{readonly min:number;readonly max:number;readonly defaultValue:number},constants:Readonly<Record<string,number>>):number{
 try{return filterIntegerOption(value,{...range,constants});}
 catch(error){
  if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw native(`Error applying option '${key}' to filter '${filter}': Result too large`,222);
  throw native(`Unable to parse "${key}" option value "${value}"`);
 }
}
const interpolationOption=(filter:string,value:string)=>interpolations[lutIntegerOption(filter,'interp',value,{min:0,max:4,defaultValue:2},{nearest:0,trilinear:1,tetrahedral:2,pyramid:3,prism:4})]!;
const unknownOption=(filter:string,key:string)=>native(`Error applying option '${key}' to filter '${filter}': Option not found`,8);
const genericOption=(filter:string,key:string)=>{
 if(key==='enable')throw refusal(`${filter} timeline (enable) is not implemented`);
 if(['threads','thread_type','extra_hw_frames'].includes(key))throw refusal(`${filter} generic option ${key} is not implemented`);
};
const errnoText={ENOENT:'No such file or directory',ENOTDIR:'Not a directory',EACCES:'Permission denied'} as const;
const errnoStatus={ENOENT:254,ENOTDIR:236,EACCES:243} as const;
/** lut3d_init()'s fopen: an empty name fails with ENOENT as fopen("") does; other names come from the command's loaded
 * files (absolute virtual paths only). */
export function loadLutFile(filter:string,path:string):Uint8Array{
 if(path==='')throw native(`: ${errnoText.ENOENT}`,errnoStatus.ENOENT);
 const file=videoFilterFile(path,filter);
 if(file.errno!==undefined)throw native(`${path}: ${errnoText[file.errno]}`,errnoStatus[file.errno]);
 return file.bytes;
}
const tableCache=new WeakMap<Uint8Array,Map<string,Lut3dTable>>();
/** The option class shared by lut3d and haldclut (lut3d_haldclut_options): lut3d's shorthand is file, clut, interp
 * (clut is accepted and unused); the file is read and parsed once per loaded content and extension. */
export function parseLut3dOptions(options:string|null):Lut3dStep{
 let file:string|null=null,interpolation:Lut3dInterpolation='tetrahedral';
 for(const {key,value}of filterOptions(options,['file','clut','interp'],rest=>native(`No option name near '${rest}'`))){
  if(key==='file')file=value;
  else if(key==='clut')lutIntegerOption('lut3d','clut',value,{min:0,max:1,defaultValue:1},{first:0,all:1});
  else if(key==='interp')interpolation=interpolationOption('lut3d',value);
  else{genericOption('lut3d',key);throw unknownOption('lut3d',key);}
 }
 let table:Lut3dTable;
 if(file===null)table=identityLut3d(32);
 else{
  const data=loadLutFile('lut3d',file),dot=file.lastIndexOf('.'),key=dot<0?'':file.slice(dot+1);
  let cache=tableCache.get(data);const cached=cache?.get(key);
  if(cached)table=cached;else{table=parseLut3dFile(file,data);if(!cache){cache=new Map();tableCache.set(data,cache);}cache.set(key,table);}
 }
 return Object.freeze({name:'lut3d',file,interpolation,table});
}
/** The files lut3d and lut1d open, from their options alone (the command layer loads them before planning). Options that
 * do not parse name no file; the parser reports them. */
export const lutInputFiles=(token:FilterToken,shorthand:readonly string[]):readonly string[]=>{
 try{let file:string|null=null;for(const {key,value}of filterOptions(token.options,shorthand))if(key==='file')file=value;return file===null||file===''?[]:[file];}catch{return [];}
};
/** haldclut's class: clut and interp (shorthand in that order), plus the framesync child options by name. */
export function parseHaldclutOptions(options:string|null):HaldclutStep{
 let clut:'first'|'all'='all',interpolation:Lut3dInterpolation='tetrahedral';const sync:{-readonly [K in keyof FrameSyncOptions]:FrameSyncOptions[K]}={...defaultFrameSyncOptions};
 for(const {key,value}of filterOptions(options,['clut','interp'],rest=>native(`No option name near '${rest}'`))){
  if(key==='clut')clut=lutIntegerOption('haldclut','clut',value,{min:0,max:1,defaultValue:1},{first:0,all:1})?'all':'first';
  else if(key==='interp')interpolation=interpolationOption('haldclut',value);
  else if(key==='eof_action')sync.eofAction=(['repeat','endall','pass'] as const)[lutIntegerOption('haldclut',key,value,{min:0,max:2,defaultValue:0},{repeat:0,endall:1,pass:2})]!;
  else if(key==='ts_sync_mode')sync.tsSyncMode=lutIntegerOption('haldclut',key,value,{min:0,max:1,defaultValue:0},{default:0,nearest:1})?'nearest':'default';
  else if(key==='shortest'||key==='repeatlast'){let flag:boolean;try{flag=filterBoolean(value);}catch{throw native(`Unable to parse "${key}" option value "${value}" as boolean`);}sync[key]=flag;}
  else{genericOption('haldclut',key);throw unknownOption('haldclut',key);}
 }
 return Object.freeze({name:'haldclut',clut,interpolation,frameSync:Object.freeze(sync)});
}
const f=Math.fround;
/** The interpolation state of one configured instance: the table, the size, size^2 and the per-channel scale. */
interface Lut3dState {readonly lut:Float32Array;readonly size:number;readonly size2:number;readonly max:number}
/** PREV(x) = (int)x and NEXT(x) = FFMIN((int)x + 1, lutsize - 1) on the clipped scaled input. */
type Interp=(state:Lut3dState,r:number,g:number,b:number,out:Float32Array)=>void;
const nearest:Interp=(s,r,g,b,out)=>{
 // NEAR(x) = (int)(x + .5): the float promoted to double before the add.
 const index=3*(Math.trunc(r+0.5)*s.size2+Math.trunc(g+0.5)*s.size+Math.trunc(b+0.5));
 out[0]=s.lut[index]!;out[1]=s.lut[index+1]!;out[2]=s.lut[index+2]!;
};
/** lerpf, contracted to fmadd: v0 + (v1 - v0) * f. */
const lerp=(v0:number,v1:number,amount:number)=>fma32(f(v1-v0),amount,v0);
const trilinear:Interp=(s,r,g,b,out)=>{
 const {lut,size,size2,max}=s,pr=Math.trunc(r),pg=Math.trunc(g),pb=Math.trunc(b),nr=Math.min(pr+1,max),ng=Math.min(pg+1,max),nb=Math.min(pb+1,max);
 const dr=f(r-pr),dg=f(g-pg),db=f(b-pb);
 const c000=3*(pr*size2+pg*size+pb),c001=3*(pr*size2+pg*size+nb),c010=3*(pr*size2+ng*size+pb),c011=3*(pr*size2+ng*size+nb);
 const c100=3*(nr*size2+pg*size+pb),c101=3*(nr*size2+pg*size+nb),c110=3*(nr*size2+ng*size+pb),c111=3*(nr*size2+ng*size+nb);
 for(let c=0;c<3;c++){
  const c00=lerp(lut[c000+c]!,lut[c100+c]!,dr),c10=lerp(lut[c010+c]!,lut[c110+c]!,dr),c01=lerp(lut[c001+c]!,lut[c101+c]!,dr),c11=lerp(lut[c011+c]!,lut[c111+c]!,dr);
  out[c]=lerp(lerp(c00,c10,dg),lerp(c01,c11,dg),db);
 }
};
/** w0*A + w1*B + w2*C + w3*D as the reference build evaluates it: w1*B rounded, then fmadd w0*A, w2*C and w3*D. */
const weighted=(w0:number,a:number,w1:number,b:number,w2:number,c:number,w3:number,d:number)=>fma32(w3,d,fma32(w2,c,fma32(w0,a,f(w1*b))));
const tetrahedral:Interp=(s,r,g,b,out)=>{
 const {lut,size,size2,max}=s,pr=Math.trunc(r),pg=Math.trunc(g),pb=Math.trunc(b),nr=Math.min(pr+1,max),ng=Math.min(pg+1,max),nb=Math.min(pb+1,max);
 const dr=f(r-pr),dg=f(g-pg),db=f(b-pb);
 const c000=3*(pr*size2+pg*size+pb),c111=3*(nr*size2+ng*size+nb);
 let w0:number,w1:number,w2:number,w3:number,x:number,y:number;
 if(dr>dg){
  if(dg>db){x=3*(nr*size2+pg*size+pb);y=3*(nr*size2+ng*size+pb);w0=f(1-dr);w1=f(dr-dg);w2=f(dg-db);w3=db;}
  else if(dr>db){x=3*(nr*size2+pg*size+pb);y=3*(nr*size2+pg*size+nb);w0=f(1-dr);w1=f(dr-db);w2=f(db-dg);w3=dg;}
  else{x=3*(pr*size2+pg*size+nb);y=3*(nr*size2+pg*size+nb);w0=f(1-db);w1=f(db-dr);w2=f(dr-dg);w3=dg;}
 }else if(db>dg){x=3*(pr*size2+pg*size+nb);y=3*(pr*size2+ng*size+nb);w0=f(1-db);w1=f(db-dg);w2=f(dg-dr);w3=dr;}
 else if(db>dr){x=3*(pr*size2+ng*size+pb);y=3*(pr*size2+ng*size+nb);w0=f(1-dg);w1=f(dg-db);w2=f(db-dr);w3=dr;}
 else{x=3*(pr*size2+ng*size+pb);y=3*(nr*size2+ng*size+pb);w0=f(1-dg);w1=f(dg-dr);w2=f(dr-db);w3=db;}
 for(let c=0;c<3;c++)out[c]=weighted(w0,lut[c000+c]!,w1,lut[x+c]!,w2,lut[y+c]!,w3,lut[c111+c]!);
};
/** c000 + A*u + B*v + C*w + E*p*q with E = ((e0 - e1) - e2) + e3: each product term fmadd-accumulated in source order,
 * the last as fmadd(E*p, q, sum). */
const pyramid:Interp=(s,r,g,b,out)=>{
 const {lut,size,size2,max}=s,pr=Math.trunc(r),pg=Math.trunc(g),pb=Math.trunc(b),nr=Math.min(pr+1,max),ng=Math.min(pg+1,max),nb=Math.min(pb+1,max);
 const dr=f(r-pr),dg=f(g-pg),db=f(b-pb);
 const c000=3*(pr*size2+pg*size+pb),c111=3*(nr*size2+ng*size+nb);
 if(dg>dr&&db>dr){
  const c001=3*(pr*size2+pg*size+nb),c010=3*(pr*size2+ng*size+pb),c011=3*(pr*size2+ng*size+nb);
  for(let c=0;c<3;c++){const o=lut[c000+c]!,v001=lut[c001+c]!,v010=lut[c010+c]!,v011=lut[c011+c]!;
   let t=fma32(f(lut[c111+c]!-v011),dr,o);t=fma32(f(v010-o),dg,t);t=fma32(f(v001-o),db,t);out[c]=fma32(f(f(f(f(v011-v001)-v010)+o)*dg),db,t);}
 }else if(dr>dg&&db>dg){
  const c001=3*(pr*size2+pg*size+nb),c100=3*(nr*size2+pg*size+pb),c101=3*(nr*size2+pg*size+nb);
  for(let c=0;c<3;c++){const o=lut[c000+c]!,v001=lut[c001+c]!,v100=lut[c100+c]!,v101=lut[c101+c]!;
   let t=fma32(f(v100-o),dr,o);t=fma32(f(lut[c111+c]!-v101),dg,t);t=fma32(f(v001-o),db,t);out[c]=fma32(f(f(f(f(v101-v001)-v100)+o)*dr),db,t);}
 }else{
  const c010=3*(pr*size2+ng*size+pb),c110=3*(nr*size2+ng*size+pb),c100=3*(nr*size2+pg*size+pb);
  for(let c=0;c<3;c++){const o=lut[c000+c]!,v010=lut[c010+c]!,v110=lut[c110+c]!,v100=lut[c100+c]!;
   let t=fma32(f(v100-o),dr,o);t=fma32(f(v010-o),dg,t);t=fma32(f(lut[c111+c]!-v110),db,t);out[c]=fma32(f(f(f(f(v110-v100)-v010)+o)*dr),dg,t);}
 }
};
const prism:Interp=(s,r,g,b,out)=>{
 const {lut,size,size2,max}=s,pr=Math.trunc(r),pg=Math.trunc(g),pb=Math.trunc(b),nr=Math.min(pr+1,max),ng=Math.min(pg+1,max),nb=Math.min(pb+1,max);
 const dr=f(r-pr),dg=f(g-pg),db=f(b-pb);
 const c000=3*(pr*size2+pg*size+pb),c010=3*(pr*size2+ng*size+pb),c101=3*(nr*size2+pg*size+nb),c111=3*(nr*size2+ng*size+nb);
 if(db>dr){
  const c001=3*(pr*size2+pg*size+nb),c011=3*(pr*size2+ng*size+nb);
  for(let c=0;c<3;c++){const o=lut[c000+c]!,v001=lut[c001+c]!,v010=lut[c010+c]!,v011=lut[c011+c]!,v101=lut[c101+c]!,v111=lut[c111+c]!;
   let t=fma32(f(v001-o),db,o);t=fma32(f(v101-v001),dr,t);t=fma32(f(v010-o),dg,t);
   t=fma32(f(f(f(f(o-v010)-v001)+v011)*db),dg,t);out[c]=fma32(f(f(f(f(v001-v011)-v101)+v111)*dr),dg,t);}
 }else{
  const c110=3*(nr*size2+ng*size+pb),c100=3*(nr*size2+pg*size+pb);
  for(let c=0;c<3;c++){const o=lut[c000+c]!,v010=lut[c010+c]!,v100=lut[c100+c]!,v101=lut[c101+c]!,v110=lut[c110+c]!,v111=lut[c111+c]!;
   let t=fma32(f(v101-v100),db,o);t=fma32(f(v100-o),dr,t);t=fma32(f(v010-o),dg,t);
   t=fma32(f(f(f(f(v100-v110)-v101)+v111)*db),dg,t);out[c]=fma32(f(f(f(f(o-v010)-v100)+v110)*dr),dg,t);}
 }
};
const interpFunctions:Readonly<Record<Lut3dInterpolation,Interp>>={nearest,trilinear,tetrahedral,pyramid,prism};
/** (int) of a float on arm64 (fcvtzs: NaN 0, saturating) followed by av_clip_uint8 / av_clip_uintp2(.., 8). */
export const clip8=(value:number)=>{if(Number.isNaN(value))return 0;const t=Math.trunc(value);return t<0?0:t>255?255:t;};
/** The per-pixel core of the eight-bit kernels: src * (1.0f/255), apply_prelut, av_clipf(* scale * lut_max, 0, lut_max),
 * the interpolation, then * 255.0f and the clip. */
function lut3dKernel(table:Lut3dTable,interpolation:Lut3dInterpolation){
 const state:Lut3dState={lut:table.lut,size:table.size,size2:table.size*table.size,max:table.size-1},interp=interpFunctions[interpolation];
 const lutMax=f(table.size-1),scaleF=f(1/255),[sr,sg,sb]=table.scale,scaleR=f(sr*lutMax),scaleG=f(sg*lutMax),scaleB=f(sb*lutMax),prelut=table.prelut,vec=new Float32Array(3);
 /** prelut_interp_1d_linear(): (s - min) * scale clipped by fmaxnm/fminnm to [0, size - 1], then lerpf between samples. */
 const prelutChannel=(index:number,s:number)=>{
  const p=prelut!,lutLast=p.size-1,scaled=f(f(s-p.min[index]!)*p.scale[index]!),x=Math.min(scaled>0?scaled:0,lutLast);
  const prev=Math.trunc(x),next=Math.min(prev+1,lutLast),lut=p.lut[index]!;
  return lerp(lut[prev]!,lut[next]!,f(x-prev));
 };
 const clip=(value:number)=>{const low=value>0?value:0;return low>lutMax?lutMax:low;};
 return (r8:number,g8:number,b8:number,out:Uint8Array,ro:number,go:number,bo:number)=>{
  let r=f(r8*scaleF),g=f(g8*scaleF),b=f(b8*scaleF);
  if(prelut&&prelut.size>0){r=prelutChannel(0,r);g=prelutChannel(1,g);b=prelutChannel(2,b);}
  interp(state,clip(f(r*scaleR)),clip(f(g*scaleG)),clip(f(b*scaleB)),vec);
  out[ro]=clip8(f(vec[0]!*255));out[go]=clip8(f(vec[1]!*255));out[bo]=clip8(f(vec[2]!*255));
 };
}
/** apply_lut() on a checked frame: the packed kernel walks ff_fill_rgba_map offsets with the pixel step and copies alpha;
 * the GBRP kernel reads the G, B, R planes. The output is a fresh tight frame. */
export function lut3dVideoFrame(frame:VideoFrameData,table:Lut3dTable,interpolation:Lut3dInterpolation,options:VideoFrameOptions,label='Lut3d'):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=checkFrame(frame,lut3dExecutableFormats,options.maxFrameBytes,label),owned=ownedCopy(frame,layout,options.signal);
 applyLut(layout,owned,lut3dKernel(table,interpolation),options.signal);
 return ownedFrame(frame,owned);
}
type Kernel=(r:number,g:number,b:number,out:Uint8Array,ro:number,go:number,bo:number)=>void;
/** Runs a per-pixel kernel in place over an owned copy (the copy already holds the source, so alpha stays). */
export function applyLut(layout:PixelLayout,owned:OwnedFrame,kernel:Kernel,signal?:AbortSignal):void{
 const map=packedRgbaMaps[layout.pixelFormat],{width,height}=layout.planes[0]!;
 if(map){
  const data=owned.planes[0]!,stride=owned.strides[0]!,step=map[3]<0?3:4,[ro,go,bo]=map;
  for(let y=0;y<height;y++){signal?.throwIfAborted();for(let x=0,o=y*stride;x<width;x++,o+=step)kernel(data[o+ro]!,data[o+go]!,data[o+bo]!,data,o+ro,o+go,o+bo);}
  return;
 }
 if(layout.pixelFormat!=='gbrp')throw new Error('LUT pixel format is not supported');
 const [gp,bp,rp]=owned.planes as [Uint8Array,Uint8Array,Uint8Array],[gs,bs,rs]=owned.strides as [number,number,number];
 // The planes of one owned buffer are distinct subarrays, so the kernel writes each channel through its own plane.
 const rgb=new Uint8Array(3);
 for(let y=0;y<height;y++){signal?.throwIfAborted();for(let x=0;x<width;x++){kernel(rp[y*rs+x]!,gp[y*gs+x]!,bp[y*bs+x]!,rgb,0,1,2);rp[y*rs+x]=rgb[0]!;gp[y*gs+x]=rgb[1]!;bp[y*bs+x]=rgb[2]!;}}
}
/** config_input(): refuses the pix_fmts members without an eight-bit kernel here before output. */
function validateFormat(filter:string,format:string){if(!lut3dExecutableFormats.includes(format))throw refusal(`${filter} pixel format ${format} is not implemented`);}
/** lut3d: one input, one output, the same frame size. enable= timelines and runtime commands (interp) are refused. */
export const lut3dOperator=defineVideoOperator<Lut3dStep>({name:'lut3d',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['lut3d','lut3d=interp=nearest','format=gbrp,lut3d=interp=prism','lut3d=interp=pyramid,hflip'],
 parse:(token:FilterToken)=>singlePad(parseLut3dOptions(token.options)),
 inputFiles:token=>lutInputFiles(token,['file','clut','interp']),
 formats:()=>lut3dPixelFormats,
 validate:format=>validateFormat('lut3d',format),
 frame:(frame,step,options)=>lut3dVideoFrame(frame,step.table,step.interpolation,options)});
const MAX_LEVEL=256;
/** config_clut(): the square part of the Hald CLUT must be level^3 pixels wide (AVERROR_INVALIDDATA, logged at warning
 * level) with 2 <= level^2 <= MAX_LEVEL (EINVAL); the padding beyond the square is ignored. */
export function haldclutLevel(clut:VideoShape):number{
 const w=Math.min(clut.width,clut.height);let level=1;
 while(level*level*level<w)level++;
 if(level*level*level!==w)throw native('The Hald CLUT width does not match the level',183);
 if(level*level>MAX_LEVEL){const maxLevel=Math.trunc(Math.sqrt(MAX_LEVEL)),maxSize=maxLevel*maxLevel*maxLevel;throw native(`Too large Hald CLUT (maximum level is ${maxLevel}, or ${maxSize}x${maxSize} CLUT)`);}
 // allocate_3dlut(ctx, level^2): a 1x1 square (level 1) is below the two-entry minimum.
 if(level*level<2)throw native('Too large or invalid 3D LUT size');
 return level*level;
}
/** config_output(): the main input's size (the CLUT's is validated by config_clut). */
export function haldclutGeometry(inputs:readonly VideoShape[]):{readonly width:number;readonly height:number}{
 const [main,clut]=inputs;if(!main||!clut||inputs.length!==2)throw refusal('haldclut takes two inputs');
 haldclutLevel(clut);return {width:main.width,height:main.height};
}
/** update_clut_packed() / update_clut_planar() for the eight-bit layouts: the square's pixels in raster order fill
 * lut[i*level2 + j*level + k] with i fastest; divided by 255 as float. The planar loader reads the G plane into r, B into
 * g and R into b, as native does. */
export function loadHaldClut(frame:VideoFrameData,layout:PixelLayout,size:number,width:number,lut:Float32Array):void{
 const size2=size*size,map=packedRgbaMaps[layout.pixelFormat];
 if(width*width!==size2*size||lut.length!==size*size2*3)throw new Error('Invalid Hald CLUT level');
 let x=0,y=0;
 if(map){
  const data=frame.planes[0]!,stride=frame.linesizes[0]!,step=map[3]<0?3:4;
  for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
   const o=y*stride+x*step,index=3*(i*size2+j*size+k);
   lut[index]=f(data[o+map[0]]!/255);lut[index+1]=f(data[o+map[1]]!/255);lut[index+2]=f(data[o+map[2]]!/255);
   if(++x===width){x=0;y++;}
  }
  return;
 }
 if(layout.pixelFormat!=='gbrp')throw new Error('Hald CLUT pixel format is not supported');
 const [gp,bp,rp]=frame.planes as [Uint8Array,Uint8Array,Uint8Array],[gs,bs,rs]=frame.linesizes as [number,number,number];
 for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
  const index=3*(i*size2+j*size+k);
  lut[index]=f(gp[y*gs+x]!/255);lut[index+1]=f(bp[y*bs+x]!/255);lut[index+2]=f(rp[y*rs+x]!/255);
  if(++x===width){x=0;y++;}
 }
}
/** One haldclut node: config_clut (level, padding notes), then update_apply_clut per framesync event: without a CLUT
 * frame the main frame passes unchanged; the LUT is reloaded from every CLUT frame (clut=all) or the first (clut=first)
 * and applied with lut3d's kernel (scale 1, no prelut). */
export function createHaldclutInstance(step:HaldclutStep,context:VideoJoinContext):VideoSyncInstance{
 const [main,clut]=context.inputs;if(!main||!clut||context.inputs.length!==2)throw refusal('haldclut takes two inputs');
 validateFormat('haldclut',main.format);validateFormat('haldclut',clut.format);
 if(clut.width>clut.height)context.report?.log?.(context.instance,32,`Padding on the right (${clut.width-clut.height}px) of the Hald CLUT will be ignored\n`);
 else if(clut.width<clut.height)context.report?.log?.(context.instance,32,`Padding at the bottom (${clut.height-clut.width}px) of the Hald CLUT will be ignored\n`);
 const size=haldclutLevel(clut),width=Math.min(clut.width,clut.height),lut=new Float32Array(size*size*size*3);
 let table:Lut3dTable|null=null,gotClut=false;
 return {stateBytes:lut.byteLength+256,
  combine(values,options){
   options.signal?.throwIfAborted();const [master,second]=values;if(!master||values.length!==2)throw new Error('haldclut framesync event without a main frame');
   if(!second)return master;
   if(step.clut==='all'||!gotClut){
    const layout=checkFrame(second,lut3dExecutableFormats,options.maxFrameBytes,'Haldclut CLUT');
    if(second.width!==clut.width||second.height!==clut.height||layout.pixelFormat!==main.format)throw new Error('Haldclut CLUT frame differs from the configured link');
    loadHaldClut(second,layout,size,width,lut);gotClut=true;table??=new Lut3dTable(size,lut,[1,1,1],null);
   }
   return lut3dVideoFrame(master,table!,step.interpolation,options,'Haldclut');
  },
  finish(){}};
}
const haldclutPads=(token:FilterToken):FilterPads<HaldclutStep>=>({inputs:2,outputs:1,configuration:parseHaldclutOptions(token.options)});
/** haldclut: main and CLUT inputs through framesync (dual input: main sync 2, CLUT EXT_NULL before and repeated after),
 * on the graph, stream, actor and timed paths. enable= (TIMELINE_INTERNAL) and runtime commands are refused. */
export const haldclutOperator=defineVideoOperator<HaldclutStep>({name:'haldclut',role:'join',paths:['graph','stream','actor','timed'],refusesCommands:true,
 examples:['split[a][b];[a][b]haldclut','split[a][b];[b]hflip[c];[a][c]haldclut=clut=first:interp=trilinear','split[a][b];[a]format=gbrp[m];[b]format=gbrp[c];[m][c]haldclut=interp=nearest'],
 parse:haldclutPads,
 formats:()=>lut3dPixelFormats,
 geometry:(_step,inputs)=>haldclutGeometry(inputs),
 frameSyncLayout:step=>frameSyncLayout(step.frameSync),
 syncInstance:(step,context)=>createHaldclutInstance(step,context),
 stateful:()=>true});
