import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiOptions} from './qoi-cases.js';
import {pbmCase} from './pbm-cases.js';
const values=['auto','0','1','2','3','16','1.5','2.5','3.5','1+2','pow(2,2)','sqrt(16)','1e1','0x2','', '-1','+1','nan','inf','1/0','-0.1','-0.0','2147483648'];
const options=[...values.map(value=>({name:JSON.stringify(value),options:['-threads',value]})),{name:'ignore-audio',options:['-threads:a','invalid']},{name:'ignore-other-index',options:['-threads:v:1','invalid']},{name:'replacement',options:['-threads','invalid','-threads','2']},{name:'different-key-order',options:['-threads:v','2','-threads','3']},{name:'ignored-between-replacement',options:['-threads','invalid','-threads:v','2','-threads','3']}];
export interface ImageDecoderThreadCase {name:string;codec:string;outputCodec:string;options:string[];bytes:Uint8Array;selection?:string[]}
export const imageDecoderThreadCases:ImageDecoderThreadCase[]=['qoi','pbm'].flatMap(codec=>options.flatMap(option=>['rawvideo','copy'].map(outputCodec=>({name:codec+'/'+outputCodec+'/'+option.name,codec,outputCodec,options:option.options,bytes:codec==='qoi'?Buffer.concat(Array.from({length:5},(_,i)=>encodeQoi(qoiFrame('rgb24',3,5,'ramp',0,i%2===1),qoiOptions).data)):Buffer.concat(Array.from({length:5},(_,i)=>pbmCase(3,5,i%3).data))}))));

for(const threads of ['1','2','3','16','auto'])imageDecoderThreadCases.push({name:'qoi/seek-linear/threads'+threads,codec:'qoi',outputCodec:'qoi',options:['-threads',threads],selection:['-ss','0.08'],bytes:imageDecoderThreadCases.find(row=>row.codec==='qoi')!.bytes});
for(const pattern of ['first','alternating','second'])for(const threads of [1,2,3,16])for(const route of ['image2pipe','qoi_pipe'])for(const seek of [null,'0','0.04'])for(const outputSeek of [false,true]){
 const bytes=Buffer.concat(Array.from({length:35},(_,i)=>encodeQoi(qoiFrame('rgb24',3,5,'ramp',0,pattern==='first'?i===0:pattern==='second'?i===1:i%2===1),qoiOptions).data));
 imageDecoderThreadCases.push({name:`qoi/state/${pattern}/t${threads}/${route}/input${seek}/output${outputSeek}`,codec:'qoi',outputCodec:'qoi',options:['-threads',String(threads),'-f',route,...(seek===null?[]:['-ss',seek])],selection:outputSeek?['-ss','0.08']:[],bytes});
}
for(const value of ['max','default','min','none','all','2147483647','2147483647.00001'])for(const outputCodec of ['rawvideo','copy'])imageDecoderThreadCases.push({name:'pbm/bounds/'+outputCodec+'/'+value,codec:'pbm',outputCodec,options:['-threads',value],bytes:imageDecoderThreadCases.find(row=>row.codec==='pbm')!.bytes});
