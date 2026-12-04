import {pngClockCases,pngRawClockCases} from './png-output-clock-cases.js';
import {pngFormats} from './png-cases.js';
export interface PngSeekSpec {name:string;global:string[];before:string[];after:string[]}
export const pngSeekSpecs:PngSeekSpec[]=['-0.04','0','0.001','0.04','0.08','0.12','1'].flatMap(seek=>[[],['-copyts'],['-copyts','-start_at_zero']].map(global=>({name:`seek${seek} ${global.join(' ')}`,global,before:['-ss',seek],after:[]})));
pngSeekSpecs.push(...[
 {name:'last timestamp flags win',global:['-copyts','-start_at_zero','-nocopyts','-nostart_at_zero'],before:['-ss','-0.04'],after:[]},
 {name:'forced input rate',global:[],before:['-ss','0.001','-r','7/3'],after:[]},
 {name:'forced decoder rate',global:['-copyts'],before:['-ss','0','-r:v','7/3'],after:['-enc_time_base','demux']},
 {name:'negative seek and input duration',global:[],before:['-ss','-0.04','-t','0.08'],after:[]},
 {name:'copyts input duration',global:['-copyts'],before:['-ss','0','-t','0.08'],after:[]},
 {name:'copyts zero input stop',global:['-copyts','-start_at_zero'],before:['-ss','0','-to','0.08'],after:[]},
 {name:'zero input duration',global:[],before:['-ss','0','-t','0'],after:[]},
 {name:'output trim and rate',global:[],before:['-ss','-0.04'],after:['-ss','0.04','-t','0.04','-r','50']},
 {name:'output stop and max rate',global:['-copyts','-start_at_zero'],before:['-ss','0'],after:['-to','0.08','-fpsmax','7/3']},
 {name:'passthrough encoder clock',global:['-copyts'],before:['-ss','0.001'],after:['-fps_mode','passthrough','-enc_time_base','1/100']},
 {name:'seek then filtered resize',global:[],before:['-ss','0.001'],after:['-vf','format=rgba,scale=7:9','-s','9x7']},
 {name:'negative seek gray filter',global:['-copyts','-start_at_zero'],before:['-ss','-0.04'],after:['-vf','format=gray','-t','0.08']},
]);
export function pngSeekCases(spec:PngSeekSpec,type:number,depth:number,route='image2pipe'){
 return pngClockCases([],type,depth,route).filter(row=>!spec.after.includes('-vf')||row.after[row.after.indexOf('-c:v')+1]!=='copy').map(row=>({...row,name:JSON.stringify({spec:spec.name,base:JSON.parse(row.name)}),before:[...spec.global,'-cpuflags','0',...row.before,...spec.before],after:[...spec.after,...row.after],nativeBefore:[...spec.global,'-cpuflags','0',...row.before,...spec.before],nativeAfter:[...spec.after,...row.after]}));
}
export function pngRawSeekCases(spec:PngSeekSpec){return pngRawClockCases([]).map(row=>({...row,name:JSON.stringify({spec:spec.name,base:row.name}),before:[...spec.global,'-cpuflags','0',...row.before,...spec.before],after:[...spec.after,...row.after],nativeBefore:[...spec.global,'-cpuflags','0',...row.before,...spec.before],nativeAfter:[...spec.after,...row.after]}));}
export const pngSeekWireGroups=pngSeekSpecs.flatMap(spec=>pngFormats.map(([type,depth])=>({spec,type,depth,name:`${spec.name} c${type} d${depth}`})));
export const pngSeekTransportGroups=pngSeekSpecs.flatMap(spec=>['png_pipe','auto'].map(route=>({spec,route,type:6,depth:8,name:`${spec.name} ${route}`})));
