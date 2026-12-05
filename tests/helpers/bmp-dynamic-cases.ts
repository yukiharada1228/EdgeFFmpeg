import {bmpColorInput,bmpColorSources} from './bmp-color-cases.js';
const profiles=[[],['-vf','null'],['-vf','scale=7:9'],['-pix_fmt','rgb24'],['-s','7x9'],['-pix_fmt','+']];
export const bmpDynamicCases=bmpColorSources.flatMap(first=>bmpColorSources.flatMap(second=>[false,true].flatMap(dimensions=>['bmp','rawvideo','copy'].flatMap(outputCodec=>profiles.flatMap((profile,index)=>['framecrc','image2pipe'].map(format=>({name:`${first}/${second}/${dimensions}/${outputCodec}/${index}/${format}`,codec:'bmp',outputCodec,bytes:Uint8Array.from(Buffer.concat([0,1,2,3,4].map(i=>{const changed=i===2||i===3;return bmpColorInput(changed?second:first,dimensions&&changed?7:3,dimensions&&changed?9:5);}))),before:['-f','image2pipe','-c:v','bmp'],after:['-c:v',outputCodec,...profile,'-f',format]})))))));
const seeds=bmpDynamicCases.filter(row=>row.name.includes('/true/')&&row.name.includes('/0/'));
bmpDynamicCases.push(...seeds.flatMap(row=>[
 {name:'input-duration',before:['-t','0.16'],after:['-ss','0.04','-r','50']},
 {name:'seek',before:['-ss','0.04'],after:[]},
 {name:'output-duration',before:[],after:['-ss','0.04','-t','0.12']},
 {name:'zero',before:[],after:['-frames:v','0']}
].map(spec=>({...row,name:`${spec.name}/${row.name}`,before:[...row.before,...spec.before],after:[...row.after,...spec.after]}))));
