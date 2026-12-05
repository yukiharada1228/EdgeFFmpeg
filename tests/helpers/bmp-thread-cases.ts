import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiOptions} from './qoi-cases.js';
import {imageDecoderThreadCases} from './image-decoder-thread-cases.js';
export interface BmpThreadCase {name:string;before:string[];after:string[];bytes:Uint8Array}
const bytes=Buffer.concat(Array.from({length:5},(_,i)=>encodeBmp({...qoiFrame('rgb24',3,5,i%2?'ramp':'wrap'),pixelFormat:'bgr24'},qoiOptions).data));
const values=imageDecoderThreadCases.filter(row=>row.codec==='pbm'&&row.outputCodec==='rawvideo');
export const bmpThreadCases:BmpThreadCase[]=values.flatMap(row=>['input','output'].flatMap(position=>['rawvideo','bmp','copy'].flatMap(codec=>['image2pipe','framecrc'].map(format=>({name:`${position}/${codec}/${format}/${row.name}`,before:['-cpuflags','0','-f','image2pipe','-c:v','bmp',...(position==='input'?row.options:[])],after:['-c:v',codec,...(position==='output'?row.options:[]),...(codec==='rawvideo'?['-pix_fmt','rgb24']:[]),'-f',format==='framecrc'?'framecrc':codec==='rawvideo'?'rawvideo':'image2pipe'],bytes})))));
export const bmpOutputSeekCases:BmpThreadCase[]=['25','30000/1001'].flatMap(rate=>['-0.06','-0.04','-0.001','0','0.001','0.04','0.06','0.08','0.16','0.2','100'].flatMap(seek=>['rawvideo','bmp','copy'].flatMap(codec=>['framecrc','wire'].flatMap(format=>[null,'0','1','3'].map(limit=>({name:`seek/${rate}/${seek}/${codec}/${format}/limit${limit}`,before:['-cpuflags','0','-f','image2pipe','-c:v','bmp','-framerate',rate],after:['-ss',seek,'-c:v',codec,...(codec==='rawvideo'?['-pix_fmt','rgb24']:[]),...(limit===null?[]:['-frames:v',limit]),'-f',format==='framecrc'?'framecrc':codec==='rawvideo'?'rawvideo':'image2pipe'],bytes}))))));

export const bmpOutputDurationCases:BmpThreadCase[]=bmpOutputSeekCases.filter(row=>row.name.endsWith("/limitnull")&&["-0.04","0","0.001","0.06"].some(seek=>row.name.includes("/"+seek+"/"))).flatMap(row=>["0","0.001","0.04","0.06","0.08","100"].flatMap(duration=>["-t","-to"].map(option=>({...row,name:row.name+"/"+option+"/"+duration,after:[...row.after,option,duration]}))));

bmpOutputDurationCases.push(...bmpOutputSeekCases.filter(row=>row.name.includes("/0/")&&row.name.endsWith("/limitnull")).flatMap(row=>[["-t","0"],["-t","0.001"],["-t","0.06"],["-t","0.04","-t","0.08"],["-to","0.08","-t","0.04"],["-t","0.04","-to","0.08"],["-t","0","-to","invalid"],["-t","invalid"],["-to","invalid"],["-t","-1"]].map((tail,index)=>({...row,name:"duration-no-seek/"+row.name+"/"+index,after:[...row.after.slice(2),...tail]}))));

export const bmpInputTimeCases:BmpThreadCase[]=bmpOutputSeekCases.filter(row=>row.name.endsWith('/limitnull')&&['0','0.06'].some(seek=>row.name.includes('/'+seek+'/'))).flatMap(row=>[[],['-ss','-0.04'],['-ss','0'],['-ss','0.001'],['-ss','0.04'],['-ss','0.06'],['-ss','0.16'],['-ss','100']].flatMap(start=>[[],['-t','0'],['-t','0.001'],['-t','0.06']].map(limit=>({...row,name:'input-time/'+row.name+'/'+start.join(':')+'/'+limit.join(':'),before:[...row.before,...start,...limit]}))));

bmpInputTimeCases.push(...bmpOutputSeekCases.filter(row=>row.name.includes('/0/')&&row.name.endsWith('/limitnull')).flatMap(row=>[['-to','0.06'],['-ss','0.04','-to','0.12'],['-ss','0.04','-to','0.001'],['-to','0'],['-t','-1'],['-t','invalid'],['-ss','invalid'],['-to','invalid'],['-to','0.16','-t','0.06'],['-t','0.06','-to','0.16'],['-t','0.04','-t','0.08']].map((tail,index)=>({...row,name:'input-controls/'+row.name+'/'+index,before:[...row.before,...tail]}))));

export const bmpTimestampCases:BmpThreadCase[]=bmpInputTimeCases.flatMap(row=>[['-copyts'],['-copyts','-start_at_zero'],['-start_at_zero'],['-copyts','-nocopyts','-start_at_zero','-nostart_at_zero']].map((flags,index)=>({...row,name:'timestamps/'+index+'/'+row.name,before:[...flags,...row.before]})));

export const bmpPipeCases:BmpThreadCase[]=bmpInputTimeCases.flatMap(row=>['explicit','default','auto'].map(mode=>({...row,name:'bmp-pipe/'+mode+'/'+row.name,before:row.before.map(value=>value==='image2pipe'?'bmp_pipe':value).filter((_,index,all)=>!(mode==='auto'&&(all[index-1]==='-f'||all[index]==='-f'))&&!(mode!=='explicit'&&(all[index-1]==='-c:v'||all[index]==='-c:v')))})));
bmpPipeCases.push(...bmpTimestampCases.filter(row=>row.name.startsWith('timestamps/0/')||row.name.startsWith('timestamps/1/')).map(row=>({...row,name:'bmp-pipe/explicit/'+row.name,before:row.before.map(value=>value==='image2pipe'?'bmp_pipe':value)})));

const largeBmpBytes=Buffer.concat(Array.from({length:5},(_,i)=>encodeBmp({...qoiFrame('rgb24',127,97,i%2?'ramp':'wrap'),pixelFormat:'bgr24'},qoiOptions).data));
bmpPipeCases.push(...bmpPipeCases.filter(row=>row.name.includes('/input-time/seek/25/0/')&&['/-ss:-0.04/','/-ss:0/','/-ss:0.04/','/-ss:0.06/'].some(tail=>row.name.endsWith(tail))).map(row=>({...row,name:'large/'+row.name,bytes:largeBmpBytes})));
