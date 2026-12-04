import {pngCase,pngFormats} from './png-cases.js';
import {pngEncoderRawCliCases} from './png-encode-cli-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const pngOutputClocks=[['-r','5'],['-r','50'],['-fpsmax','7/3'],['-fps_mode','cfr'],['-fps_mode','vfr'],['-fps_mode','passthrough'],['-enc_time_base','1/100'],['-enc_time_base','demux'],['-enc_time_base','filter'],['-r','50','-enc_time_base','1/7']] as const;
export interface PngClockCase extends PngEncodeCliCase {nativeBefore:string[];nativeAfter:string[]}
export function pngClockCases(options:readonly string[],type:number,depth:number,route='image2pipe',forced=false):PngClockCase[]{
 const bytes=Uint8Array.from(Buffer.concat([0,1,2].map(seed=>pngCase(3,5,depth,type,seed%2,seed,false,7,false,seed).data))),rows:PngClockCase[]=[];
 for(const codec of ['rawvideo','copy','png'])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2,null]){
  const before=[...(route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png']),...(forced?['-r','7/3']:[])],after=[...options,'-c:v',codec,'-pred','mixed','-compression_level','0',...(limit===null?[]:['-frames:v',String(limit)]),'-bitexact','-f',format];
  // Encoder-private options require an actual PNG encoder in both frontends.
  if(codec!=='png')after.splice(after.indexOf('-pred'),4);
  const nativeBefore=route==='auto'?['-f','image2pipe','-c:v','png','-framerate',forced&&codec!=='copy'?'7/3':'25']:['-f','image2pipe','-c:v','png',...(forced?['-r','7/3']:[])],nativeAfter=[...(route==='auto'&&forced&&codec==='copy'?['-r','7/3']:[]),...after];
  if(route==='auto'&&forced&&codec==='copy'){const at=nativeAfter.indexOf('-fpsmax');if(at>=0)nativeAfter.splice(at,2);}
  if(route==='auto'&&forced&&codec!=='copy'){const at=nativeAfter.indexOf('demux');if(at>=0)nativeAfter[at]='1/25';}
  rows.push({name:JSON.stringify({options,type,depth,route,forced,codec,format,limit}),bytes,before,after,nativeBefore,nativeAfter});
 }return rows;
}
export const pngClockWireGroups=pngOutputClocks.flatMap((options,index)=>pngFormats.map(([type,depth])=>({options,type,depth,name:`wire ${index} c${type} depth${depth}`})));
export const pngClockTransportGroups=pngOutputClocks.flatMap((options,index)=>['png_pipe','auto'].flatMap(route=>[false,true].map(forced=>({options,type:6,depth:8,route,forced,name:`transport ${index} ${route} forced${forced}`}))));
export function pngRawClockCases(options:readonly string[]):PngClockCase[]{return pngEncoderRawCliCases('rgba').filter(row=>row.name.startsWith('rgba false')&&row.name.endsWith('true')).map(row=>({...row,name:row.name+' '+options.join(' '),after:[...options,...row.after],nativeBefore:row.before,nativeAfter:[...options,...row.after]}));}
export const pngInvalidClocks=[['-r','5','-fps_mode','passthrough'],['-r','5','-fpsmax','10'],['-enc_time_base','bad'],['-fps_mode','bad']] as const;
