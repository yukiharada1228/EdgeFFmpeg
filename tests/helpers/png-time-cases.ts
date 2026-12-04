import {pngClockCases,pngRawClockCases} from './png-output-clock-cases.js';
import {pngFormats} from './png-cases.js';
import type {PngClockCase} from './png-output-clock-cases.js';
export const pngTimeOptions:readonly {before:readonly string[];after:readonly string[]}[]=[
 {before:[],after:['-ss','0.02']},{before:[],after:['-ss','0.04']},{before:[],after:['-ss','0.06']},{before:[],after:['-ss','-0.04']},
 {before:[],after:['-t','0']},{before:[],after:['-t','0.000001']},{before:[],after:['-t','0.06']},{before:[],after:['-ss','0.04','-t','0.04']},
 {before:[],after:['-ss','0.08','-to','0.16']},{before:[],after:['-ss','0.16']},{before:['-t','0'],after:[]},{before:['-t','0.06'],after:[]},
 {before:['-to','0.08'],after:['-ss','0.02']},{before:['-t','0.08'],after:['-t','0.06','-r','50']},
 {before:[],after:['-ss','0.02','-t','0.06','-enc_time_base','1/100']},{before:[],after:['-ss','-0.04','-t','0.08','-fps_mode','cfr']},
];
type Setting=typeof pngTimeOptions[number];
function timed(rows:PngClockCase[],setting:Setting){return rows.map(row=>({...row,name:JSON.stringify({time:setting,base:row.name.startsWith('{')?JSON.parse(row.name):row.name}),before:[...row.before,...setting.before],nativeBefore:[...row.nativeBefore,...setting.before],after:[...setting.after,...row.after],nativeAfter:[...row.nativeAfter,...setting.after]}));}
export function pngTimeCases(options:Setting,type:number,depth:number,route='image2pipe',forced=false){return timed(pngClockCases([],type,depth,route,forced),options);}
export function pngRawTimeCases(options:Setting){return timed(pngRawClockCases([]),options);}
export const pngTimeWireGroups=pngTimeOptions.flatMap((options,index)=>pngFormats.map(([type,depth])=>({options,type,depth,name:`wire ${index} c${type} depth${depth}`})));
export const pngTimeTransportGroups=pngTimeOptions.flatMap((options,index)=>['png_pipe','auto'].flatMap(route=>[false,true].map(forced=>({options,type:6,depth:8,route,forced,name:`transport ${index} ${route} forced${forced}`}))));
export const pngInvalidTimeCases=[{before:['-t','-1'],after:[]},{before:['-to','-1'],after:[]},{before:[],after:['-t','-1']},{before:[],after:['-ss','bad']},{before:[],after:['-ss','0.08','-to','0.04']},{before:[],after:['-t','bad']}].flatMap(setting=>['image2pipe','png_pipe','auto','rawvideo'].map(route=>{
 const rows=route==='rawvideo'?pngRawTimeCases(setting):pngTimeCases(setting,6,8,route),row=rows.find(row=>{const at=row.after.indexOf('-f');return row.after[at+1]==='framecrc'&&row.after.includes('2')&&row.after[row.after.indexOf('-c:v')+1]==='png';})!;
 return {row,route,name:route+' input '+setting.before.join(' ')+' output '+setting.after.join(' ')};
}));
