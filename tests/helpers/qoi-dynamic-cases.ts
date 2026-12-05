import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiOptions} from './qoi-cases.js';
const profiles=[[],['-vf','null'],['-vf','scale=7:9'],['-vf','format=gray'],['-pix_fmt','rgba'],['-s','7x9'],['-pix_fmt','+'],['-pix_fmt','+rgb24'],['-pix_fmt','+','-vf','scale=7:9']];
export const qoiDynamicCases=['rgb24','rgba'].flatMap(first=>['rgb24','rgba'].flatMap(second=>[false,true].flatMap(dimensions=>['qoi','rawvideo','copy'].flatMap(outputCodec=>profiles.flatMap((profile,index)=>['framecrc','image2pipe'].map(format=>({name:`${first}/${second}/${dimensions}/${outputCodec}/${index}/${format}`,codec:'qoi',outputCodec,bytes:Uint8Array.from(Buffer.concat([0,1,2,3,4].map(i=>{const changed=i===2||i===3;return encodeQoi(qoiFrame((changed?second:first) as 'rgb24'|'rgba',dimensions&&changed?7:3,dimensions&&changed?9:5,'palette',0,i%2===1),qoiOptions).data;}))),before:['-f','image2pipe','-c:v','qoi'],after:['-c:v',outputCodec,...profile,'-f',format]})))))));
const seeds=qoiDynamicCases.filter(row=>row.name.includes('/true/')&&(row.name.includes('/0/')||row.name.includes('/2/')||row.name.includes('/6/')));
qoiDynamicCases.push(...seeds.flatMap(row=>[
 {name:'input-duration',before:['-t','0.16'],after:['-ss','0.04','-r','50']},
 {name:'seek',before:['-ss','0.04'],after:[]},
 {name:'output-duration',before:[],after:['-ss','0.04','-t','0.12']},
 {name:'zero',before:[],after:['-frames:v','0']},
 {name:'eof',before:[],after:['-ss','100']},
 {name:'input-rate',before:['-r','50'],after:['-r','25']}
].map(spec=>({...row,name:`${spec.name}/${row.name}`,before:[...row.before,...spec.before],after:[...row.after,...spec.after]}))));
