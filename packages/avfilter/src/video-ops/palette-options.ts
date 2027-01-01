// SPDX-License-Identifier: LGPL-2.1-or-later
// Option tables adapted from pinned FFmpeg libavfilter/vf_palettegen.c (palettegen_options, init) and
// libavfilter/vf_paletteuse.c (paletteuse_options), parsed with the ff_filter_opt_parse and set_string_number /
// set_string_bool / set_string_color rules of libavutil/opt.c. See ../../NOTICE-PALETTE.
import {scanTrimOptions} from '../trim-options.js';
import {VideoFilterParseError} from './descriptor.js';
import {filterBoolean} from './options.js';
import {parseAvColor} from './colorkey.js';
import type {PalettegenSettings,PalettegenStatsMode,PaletteuseSettings,PaletteuseDither} from '../video-palette.js';
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(filter:string,name:string,reason:string)=>`Error applying option '${name}' to filter '${filter}': ${reason}`;
const generic=['threads','thread_type','extra_hw_frames'];
const builtins=['E','PI','PHI','QP2LAMBDA'];
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/**
 * set_string_number then write_number for AV_OPT_TYPE_INT: a unit constant by exact name, else a decimal literal, a unit
 * constant or default/max/min/none/all, range checked as a double and stored with llrint. Other expressions are refused.
 */
function integer(filter:string,name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>=new Map()):number{
 if(constants.has(text))return constants.get(text)!;
 const compact=text.replace(/[ \t\n\v\f\r]/g,''),words=new Map([...constants,['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
 const invalid=()=>native(applying(filter,name,'Invalid argument'),234);
 let value:number;
 if(compact==='')throw invalid();
 if(decimal.test(compact))value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw invalid();
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw invalid();
 else throw refusal(`Only numeric ${filter} ${name} values are implemented`);
 if(maximum<value||minimum>value)throw native(applying(filter,name,'Result too large'),222);
 return llrint(value);
}
function bool(filter:string,name:string,text:string):boolean{
 if(text==='auto')throw native(applying(filter,name,'Invalid argument'),234);
 try{return filterBoolean(text);}catch{throw native(applying(filter,name,'Invalid argument'),234);}
}
/** Scans ff_filter_opt_parse pairs: quoting, option files, generic options and the timeline are handled like Native. */
function scan(filter:string,args:string|null,shorthand:readonly string[]):{readonly name:string;readonly value:string}[]{
 if(args===null)return [];
 if(/['\\]/.test(args))throw refusal(`Quoted or escaped ${filter} options are not implemented`);
 const pairs=scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)});let timeline=false;
 for(const {name}of pairs){
  if(name==='enable'){timeline=true;continue;}
  if(name.startsWith('/')&&(shorthand.includes(name.slice(1))||generic.includes(name.slice(1))))throw refusal(`${filter} option ${name} (loading the value from a file) is not implemented`);
  if(generic.includes(name))throw refusal(`${filter} generic option ${name} is not implemented`);
  if(!shorthand.includes(name))throw native(applying(filter,name,'Option not found'),8);
 }
 // No timeline support: filter initialization fails with AVERROR_PATCHWELCOME after the options are applied.
 const checked=pairs.filter(pair=>pair.name!=='enable');
 if(timeline)return [...checked,{name:'enable',value:''}];
 return checked;
}
const statsModes:ReadonlyMap<string,number>=new Map([['full',0],['diff',1],['single',2]]);
const statsNames:readonly PalettegenStatsMode[]=['full','diff','single'];
/** palettegen_options in AVOption order (the ff_filter_opt_parse shorthand), then init's max_colors check. */
export function parsePalettegenOptions(args:string|null):PalettegenSettings{
 let maxColors=256,reserveTransparent=true,transparencyColor:readonly [number,number,number,number]=[0,255,0,255],statsMode=0,timeline=false;
 for(const {name,value}of scan('palettegen',args,['max_colors','reserve_transparent','transparency_color','stats_mode'])){
  if(name==='enable')timeline=true;
  else if(name==='max_colors')maxColors=integer('palettegen',name,value,2,256,256);
  else if(name==='reserve_transparent')reserveTransparent=bool('palettegen',name,value);
  else if(name==='stats_mode')statsMode=integer('palettegen',name,value,0,2,0,statsModes);
  else if(name==='transparency_color'){
   if(/^(random|bikeshed)(@|$)/i.test(value.replace(/^(#|0x)/,'')))throw refusal('Random palettegen transparency colors are not implemented');
   try{transparencyColor=parseAvColor(value);}catch{throw native(applying('palettegen',name,'Invalid argument'),234);}
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'palettegen'",176);
 if(maxColors-(reserveTransparent?1:0)<2)throw native('max_colors=2 is only allowed without reserving a transparent color slot',234);
 return Object.freeze({maxColors,reserveTransparent,transparencyColor:Object.freeze([...transparencyColor]) as unknown as readonly [number,number,number,number],statsMode:statsNames[statsMode]!});
}
const dithers:readonly PaletteuseDither[]=['none','bayer','heckbert','floyd_steinberg','sierra2','sierra2_4a','sierra3','burkes','atkinson'];
const ditherConstants:ReadonlyMap<string,number>=new Map(dithers.slice(1).map(name=>[name,dithers.indexOf(name)]));
/** paletteuse_options in AVOption order; debug_kdtree (a Graphviz dump to a file) is refused. */
export function parsePaletteuseOptions(args:string|null):PaletteuseSettings{
 let dither=5,bayerScale=2,diffMode=0,newPalette=false,alphaThreshold=128,timeline=false;
 for(const {name,value}of scan('paletteuse',args,['dither','bayer_scale','diff_mode','new','alpha_threshold','debug_kdtree'])){
  if(name==='enable')timeline=true;
  else if(name==='dither')dither=integer('paletteuse',name,value,0,8,5,ditherConstants);
  else if(name==='bayer_scale')bayerScale=integer('paletteuse',name,value,0,5,2);
  else if(name==='diff_mode')diffMode=integer('paletteuse',name,value,0,1,0,new Map([['rectangle',1]]));
  else if(name==='new')newPalette=bool('paletteuse',name,value);
  else if(name==='alpha_threshold')alphaThreshold=integer('paletteuse',name,value,0,255,128);
  else if(name==='debug_kdtree')throw refusal('paletteuse debug_kdtree (writing a Graphviz file) is not implemented');
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'paletteuse'",176);
 return Object.freeze({dither:dithers[dither]!,bayerScale,diffMode:diffMode?'rectangle' as const:'none' as const,newPalette,alphaThreshold});
}
