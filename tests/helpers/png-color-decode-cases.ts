import {cases,sequences,annotate} from '../../tools/differential-runner/png-color/fixtures.mjs';
import {pngCase,pngFormats} from './png-cases.js';
export const pngColorDecodeCases=cases.filter(row=>!row.name.includes('icc'));
export const pngColorSequenceCases=sequences.flatMap(([name,before,after])=>[1,2,3,8,16].map(threads=>({name:name+' threads'+threads,threads,bytes:Uint8Array.from(Buffer.concat(Array.from({length:35},(_,i)=>annotate(before(i),after?.(i)??[]))))})));
export const pngColorWireCases=pngFormats.map(([type,depth])=>({name:`c${type}d${depth}`,cases:['srgb-2','gamma-45455','cicp-9-17-0','cicp-0-0-1','late-gamma'].map(name=>{
 const tagged=pngColorDecodeCases.find(row=>row.name===name)!.bytes,source=pngCase(3,5,depth,type,0,4,false,65536).data,tagView=new DataView(tagged.buffer,tagged.byteOffset,tagged.byteLength),tags:Uint8Array[]=[];for(let at=8;at<tagged.length;){const length=tagView.getUint32(at),end=at+length+12,type=String.fromCharCode(...tagged.subarray(at+4,at+8));if(['sRGB','cICP','cHRM','gAMA'].includes(type))tags.push(tagged.subarray(at,end));at=end;}
 const at=name==='late-gamma'?source.length-12:33;return {name:name+` c${type}d${depth}`,bytes:Uint8Array.from(Buffer.concat([source.subarray(0,at),...tags,source.subarray(at)]))};
})}));
export const pngColorCommands=[[],['-ss','0.04'],['-ss','0.64'],['-frames:v','0'],['-ss','0.64','-frames:v','2'],['-vf','null'],['-vf','copy'],['-vf','scale=3:5'],['-vf','scale=7:9']];
export const pngColorPaletteCommands=[['-vf','format=pal8'],['-vf','scale=7:9,format=pal8']];

export const pngColorInputSeekCases=pngColorSequenceCases.flatMap(row=>['image2pipe','png_pipe'].flatMap(route=>['-0.04','0','0.001','0.04','0.64'].map(seek=>({...row,route,seek,name:row.name.replace(' threads','/t')+'/'+(route==='image2pipe'?'pipe':'indexed')+'/ss'+seek}))));
