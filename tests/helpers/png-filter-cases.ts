import {pngClockCases,pngRawClockCases} from './png-output-clock-cases.js';
import {pngFormats} from './png-cases.js';
import type {PngClockCase} from './png-output-clock-cases.js';
export const pngFilterOptions=[['-vf','null'],['-vf','format=rgba'],['-vf','format=gray'],['-vf','scale=7:9'],['-vf','format=rgba,scale=7:9'],['-vf','scale=7:9,format=gray'],['-s','7x9'],['-s:v','9x7','-pix_fmt','rgba'],['-vf','scale=2:3','-s','9x7'],['-s:0','2x3','-s:v:0','7x9','-pix_fmt','gray']] as const;
function filtered(rows:PngClockCase[],options:readonly string[],timed:boolean){return rows.filter(row=>!options.includes('-vf')||row.after[row.after.indexOf('-c:v')+1]!=='copy').map(row=>({...row,name:JSON.stringify({filter:options,timed,base:row.name}),before:['-cpuflags','0',...row.before],nativeBefore:['-cpuflags','0',...row.nativeBefore],after:[...options,...(timed?['-ss','0.04','-t','0.08','-r','50']:[]),...row.after],nativeAfter:[...row.nativeAfter,...options,...(timed?['-ss','0.04','-t','0.08','-r','50']:[])]}));}
export function pngFilterCases(options:readonly string[],type:number,depth:number,route='image2pipe',timed=false){return filtered(pngClockCases([],type,depth,route),options,timed);}
export function pngRawFilterCases(options:readonly string[]){return filtered(pngRawClockCases([]),options,false);}
export const pngFilterWireGroups=pngFilterOptions.flatMap((options,index)=>pngFormats.map(([type,depth])=>({options,type,depth,name:`wire ${index} c${type} depth${depth}`})));
export const pngFilterTransportGroups=pngFilterOptions.flatMap((options,index)=>['png_pipe','auto'].flatMap(route=>[false,true].map(timed=>({options,type:6,depth:8,route,timed,name:`transport ${index} ${route} timed${timed}`}))));
