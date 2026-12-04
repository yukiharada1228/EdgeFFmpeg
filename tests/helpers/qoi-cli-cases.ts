import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiVisible,qoiOptions,qoiPatterns} from './qoi-cases.js';
export interface QoiCliCase {nativeFile?:boolean;name:string;bytes:Uint8Array;before:string[];after:string[]}
export function qoiCliStream(pixel:'rgb24'|'rgba',linear=false){return Uint8Array.from(['black','ramp','palette'].flatMap(pattern=>Array.from(encodeQoi(qoiFrame(pixel,3,5,pattern,0,linear),qoiOptions).data)));}
export function qoiCliCases(pixel:'rgb24'|'rgba',linear:boolean,inputFormat:'image2pipe'|'qoi_pipe',codec:string):QoiCliCase[]{
 const bytes=qoiCliStream(pixel,linear),rows:QoiCliCase[]=[];
 for(const rate of ['25','30000/1001','1+2'])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2,null])for(const bitexact of [false,true])rows.push({name:`${pixel} linear${linear} ${inputFormat} ${codec} ${rate} ${format} frames${limit} bitexact${bitexact}`,bytes,before:['-f',inputFormat,...(inputFormat==='image2pipe'?['-c:v','qoi']:[]),'-framerate',rate],after:[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v',codec,...(bitexact?['-bitexact']:[]),'-f',format]});return rows;
}
export function qoiRawCliCases(pixel:'rgb24'|'rgba',linear:boolean):QoiCliCase[]{const bytes=Uint8Array.from(['black','ramp','palette'].flatMap(pattern=>Array.from(qoiVisible(qoiFrame(pixel,3,5,pattern))))),rows:QoiCliCase[]=[];for(const rate of ['25','30000/1001','1+2'])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2,null])for(const bitexact of [false,true])rows.push({name:`raw ${pixel} linear${linear} ${rate} ${format} frames${limit} bitexact${bitexact}`,bytes,before:['-f','rawvideo','-pixel_format',pixel,'-s','3x5','-framerate',rate,...(linear?['-color_trc','linear']:[])],after:[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v','qoi',...(bitexact?['-bitexact']:[]),'-f',format]});return rows;}

export const qoiColorInputFormats=['rgb24','rgba','bgr24','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gray','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb555le','rgb565le','rgb444le','rgb8','bgr8','rgb4_byte','bgr4_byte','pal8','monob'];

export function qoiColorCliCases(pixel:string,scalar:boolean):QoiCliCase[]{const rows:QoiCliCase[]=[];for(const size of [3,9])for(const target of [null,'rgb24','rgba','bgra','gray'])for(const alpha of pixel==='pal8'?[false,true]:[false]){const frame=pngEncoderFrame(pixel,size,5,alpha);rows.push({name:JSON.stringify({pixel,scalar,size,target,alpha}),bytes:pngEncoderWire(frame),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',pixel,'-s',`${size}x5`],after:['-c:v','qoi',...(target?['-pix_fmt',target]:[]),'-frames:v','1','-bitexact','-f','image2pipe']});}return rows;}
export function qoiDecodeColorCliCases(pixel:'rgb24'|'rgba',scalar:boolean):QoiCliCase[]{const rows:QoiCliCase[]=[];for(const target of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','gray','yuv420p','yuva420p','yuv422p','yuv444p','nv12','nv21'])for(const format of ['rawvideo','framecrc'])rows.push({name:JSON.stringify({pixel,scalar,target,format}),bytes:qoiCliStream(pixel),before:[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','qoi'],after:['-c:v','rawvideo','-pix_fmt',target,'-bitexact','-f',format]});return rows;}

export const qoiTransferPatterns=[[false,false,true],[false,true,false],[false,true,true],[true,false,false],[true,false,true],[true,true,false]] as const;
export function qoiMixedCliCases(flags:readonly boolean[],codec:string,inputFormat:'image2pipe'|'qoi_pipe'):QoiCliCase[]{const bytes=Uint8Array.from(flags.flatMap((linear,i)=>Array.from(encodeQoi(qoiFrame('rgba',3,5,['ramp','palette','black'][i]!,0,linear),qoiOptions).data))),rows:QoiCliCase[]=[];for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2,null])for(const bitexact of [false,true])rows.push({name:`mixed${flags.map(Number).join('')} ${inputFormat} ${codec} ${format} frames${limit} bitexact${bitexact}`,bytes,before:['-f',inputFormat,...(inputFormat==='image2pipe'?['-c:v','qoi']:[])],after:[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v',codec,...(bitexact?['-bitexact']:[]),'-f',format]});return rows;}

export const qoiFilterChains=['null','hflip','vflip','transpose=1','hflip,vflip,transpose=2','scale=7:9','scale=2:3,format=gray','format=rgba,hflip','format=rgb24,vflip','format=gray,scale=9:7','scale=9:7,format=yuv420p','format=yuv444p,transpose=1,scale=5:9'];
export function qoiFilterCliCases(filter:string):QoiCliCase[]{
 const rows:QoiCliCase[]=[];
 for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])for(const raw of [false,true])for(const codec of raw?['qoi']:['rawvideo','qoi'])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2]){
  const row=(raw?qoiRawCliCases(pixel,linear):qoiCliCases(pixel,linear,'qoi_pipe',codec)).find(row=>row.name.includes('25 '+format+' frames'+limit+' bitexacttrue'))!;
  rows.push({...row,name:JSON.stringify({filter,pixel,linear,raw,codec,format,limit}),after:['-vf',filter,...row.after]});
 }
 return rows;
}

export const qoiSizeOptions=[['-s','7x9'],['-s:v','9x7','-pix_fmt','rgba'],['-vf','transpose=1','-s:v:0','5x8'],['-vf','scale=2:3','-s','9x7'],['-s:0','2x3','-s:v:0','7x9','-pix_fmt','gray'],['-s:a','not-a-size']] as const;
export function qoiSizeCliCases(options:readonly string[]):QoiCliCase[]{
 const rows:QoiCliCase[]=[];
 for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])for(const raw of [false,true])for(const codec of raw?['qoi']:['rawvideo','qoi',...(!options.includes('-vf')?['copy']:[])])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2]){
  const row=(raw?qoiRawCliCases(pixel,linear):qoiCliCases(pixel,linear,'qoi_pipe',codec)).find(row=>row.name.includes('25 '+format+' frames'+limit+' bitexacttrue'))!;
  rows.push({...row,name:JSON.stringify({sizeOptions:options,pixel,linear,raw,codec,format,limit}),after:[...options,...row.after]});
 }
 return rows;
}

export const qoiInputRateOptions=[['-framerate','25','-r','5'],['-r:v:0','30000/1001','-framerate','3'],['-r','bad','-r:0','7/3'],['-r:a','11'],['-framerate','7/3','-r:v','30'],['-r:v','1+2','-r:a','11']] as const;
export function qoiInputRateCliCases(options:readonly string[]):QoiCliCase[]{
 const rows:QoiCliCase[]=[];
 for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])for(const inputFormat of ['qoi_pipe','image2pipe','rawvideo','auto'])for(const codec of inputFormat==='rawvideo'?['qoi']:['rawvideo','qoi','copy'])for(const format of ['rawvideo','framecrc','image2pipe']){
  const row=(inputFormat==='rawvideo'?qoiRawCliCases(pixel,linear):qoiCliCases(pixel,linear,inputFormat==='image2pipe'?'image2pipe':'qoi_pipe',codec)).find(row=>row.name.includes('25 '+format+' frames2 bitexacttrue'))!;
  const before=row.before.slice();before.splice(before.indexOf('-framerate'),2);if(inputFormat==='auto')before.splice(0,2);
  rows.push({...row,name:JSON.stringify({inputRates:options,pixel,linear,inputFormat,codec,format}),before:[...before,...options]});
 }
 return rows;
}

export function qoiInvalidInputRateCases():QoiCliCase[]{
 const rows:QoiCliCase[]=[];for(const inputFormat of ['qoi_pipe','image2pipe','rawvideo','auto'])for(const options of [['-r','0'],['-r:a','bad'],['-r:v:0','-1']]){
 if(inputFormat==='auto'&&options[0]==='-r:a')continue;
 const row=qoiInputRateCliCases(['-r','5']).find(row=>{const p=JSON.parse(row.name) as {inputFormat:string;pixel:string;linear:boolean;codec:string;format:string};return p.inputFormat===inputFormat&&p.pixel==='rgba'&&!p.linear&&p.codec==='qoi'&&p.format==='framecrc';})!;
 rows.push({...row,name:JSON.stringify({inputFormat,invalidRate:options}),before:[...row.before.slice(0,-2),...options]});
 }return rows;
}

export const qoiIgnoredAutoRateCases=()=>qoiInputRateCliCases(['-r:a','bad']).filter(row=>(JSON.parse(row.name) as {inputFormat:string}).inputFormat==='auto');

export const qoiOutputClockOptions=[['-r','5'],['-r','50'],['-fpsmax','7/3'],['-fps_mode','cfr'],['-fps_mode','vfr'],['-fps_mode','passthrough'],['-enc_time_base','1/100'],['-enc_time_base','demux'],['-enc_time_base','filter'],['-r','50','-enc_time_base','1/7']] as const;
export function qoiOutputClockCliCases(options:readonly string[],pixel:'rgb24'|'rgba',forced=false):QoiCliCase[]{
 const rows:QoiCliCase[]=[];
 for(const inputFormat of ['qoi_pipe','image2pipe','rawvideo','auto'])for(const codec of inputFormat==='rawvideo'?['qoi']:['rawvideo','qoi','copy'])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [0,2,null]){
  const row=(inputFormat==='rawvideo'?qoiRawCliCases(pixel,true):qoiCliCases(pixel,true,inputFormat==='image2pipe'?'image2pipe':'qoi_pipe',codec)).find(row=>row.name.includes('25 '+format+' frames'+limit+' bitexacttrue'))!;
  const before=[...row.before];if(inputFormat==='auto')before.splice(0,2);if(forced)before.push('-r','7/3');
  rows.push({...row,name:JSON.stringify({outputClock:options,pixel,inputFormat,codec,format,limit,forced}),before,after:[...options,...row.after]});
 }return rows;
}

export function qoiInvalidOutputClockCases():QoiCliCase[]{
 const rows:QoiCliCase[]=[];for(const options of [['-r','5','-fps_mode','passthrough'],['-r','5','-fpsmax','10'],['-enc_time_base','bad'],['-fps_mode','bad']])for(const inputFormat of ['qoi_pipe','image2pipe','rawvideo','auto']){
  const row=qoiOutputClockCliCases([], 'rgba').find(row=>{const p=JSON.parse(row.name) as {inputFormat:string;codec:string;format:string;limit:number};return p.inputFormat===inputFormat&&p.codec==='qoi'&&p.format==='framecrc'&&p.limit===2;})!;
  rows.push({...row,name:JSON.stringify({invalidOutputClock:options,inputFormat}),after:[...options,...row.after]});
 }return rows;
}

export function qoiFilteredOutputClockCases(passthrough:boolean):QoiCliCase[]{const options=[...(passthrough?['-fps_mode','passthrough','-enc_time_base','1/100']:['-r','50']),'-vf','scale=7:9,format=gray,hflip','-s','5x7','-pix_fmt','rgba'];return (['rgb24','rgba'] as const).flatMap(pixel=>qoiOutputClockCliCases(options,pixel).filter(row=>(JSON.parse(row.name) as {codec:string}).codec!=='copy'));}

export const qoiTimeOptions:readonly {before:readonly string[];after:readonly string[]}[]=[
 {before:[],after:['-ss','0.02']},{before:[],after:['-ss','0.04']},{before:[],after:['-ss','0.06']},{before:[],after:['-ss','-0.04']},
 {before:[],after:['-t','0']},{before:[],after:['-t','0.000001']},{before:[],after:['-t','0.06']},{before:[],after:['-ss','0.04','-t','0.04']},
 {before:[],after:['-ss','0.08','-to','0.16']},{before:[],after:['-ss','0.16']},{before:['-t','0'],after:[]},{before:['-t','0.06'],after:[]},
 {before:['-to','0.08'],after:['-ss','0.02']},{before:['-t','0.08'],after:['-t','0.06','-r','50']},
 {before:[],after:['-ss','0.02','-t','0.06','-enc_time_base','1/100']},{before:[],after:['-ss','-0.04','-t','0.08','-fps_mode','cfr']},
];
export function qoiTimeCliCases(options:{before:readonly string[];after:readonly string[]},pixel:'rgb24'|'rgba'):QoiCliCase[]{return qoiOutputClockCliCases(options.after,pixel).map(row=>({...row,name:JSON.stringify({timeOptions:options,pixel,base:JSON.parse(row.name) as unknown}),before:[...row.before,...options.before]}));}

export function qoiMixedTimeCliCases(flags:readonly boolean[],start:string):QoiCliCase[]{const rows:QoiCliCase[]=[];for(const inputFormat of ['qoi_pipe','image2pipe','auto'])for(const codec of ['rawvideo','qoi','copy'])for(const row of qoiMixedCliCases(flags,codec,inputFormat==='image2pipe'?'image2pipe':'qoi_pipe').filter(row=>row.name.includes('bitexacttrue'))){const before=[...row.before];if(inputFormat==='auto')before.splice(0,2);rows.push({...row,name:JSON.stringify({mixedTime:flags,start,inputFormat,codec,base:row.name}),before,after:['-ss',start,...row.after]});}return rows;}

export function qoiCombinedTimeCliCases(filtered:boolean,pixel:'rgb24'|'rgba'):QoiCliCase[]{const options=filtered?{before:['-t','0.08'],after:['-ss','0.02','-t','0.06','-r','50','-vf','scale=7:9,format=gray,hflip','-s','5x7','-pix_fmt','rgba']}:{before:['-r','7/3','-t','0.8'],after:['-ss','0.3','-t','0.6','-r','5']};return qoiTimeCliCases(options,pixel).filter(row=>!filtered||(JSON.parse(row.name) as {base:{codec:string}}).base.codec!=='copy');}

export function qoiInvalidTimeCases():QoiCliCase[]{const options=[{before:['-t','-1'],after:[]},{before:['-to','-1'],after:[]},{before:[],after:['-t','-1']},{before:[],after:['-ss','bad']},{before:[],after:['-ss','0.08','-to','0.04']},{before:[],after:['-t','bad']}];return options.flatMap(options=>['qoi_pipe','image2pipe','rawvideo','auto'].map(inputFormat=>qoiTimeCliCases(options,'rgba').find(row=>{const p=JSON.parse(row.name) as {base:{inputFormat:string;codec:string;format:string;limit:number}};return p.base.inputFormat===inputFormat&&p.base.codec==='qoi'&&p.base.format==='framecrc'&&p.base.limit===2;})!));}

export const qoiInputSeekStarts=['-0.04','0','0.001','0.02','0.04','0.08','0.12','1'];
export function qoiInputSeekCliCases(start:string,pixel:'rgb24'|'rgba'):QoiCliCase[]{return qoiOutputClockCliCases([],pixel).map(row=>({...row,nativeFile:true,name:JSON.stringify({inputSeek:start,pixel,base:JSON.parse(row.name) as unknown}),before:[...row.before,'-ss',start]}));}

export function qoiLargeInputSeekCases(start:string,pixel:'rgb24'|'rgba'):QoiCliCase[]{const bytes=Uint8Array.from(['black','ramp','palette','random','luma','wrap'].flatMap(pattern=>Array.from(encodeQoi(qoiFrame(pixel,257,97,pattern,0,true),qoiOptions).data)));return qoiInputSeekCliCases(start,pixel).filter(row=>{const p=(JSON.parse(row.name) as {base:{inputFormat:string;format:string;limit:number|null}}).base;return p.inputFormat!=='rawvideo'&&p.format!=='rawvideo'&&p.limit!==null;}).map(row=>({...row,name:'large '+row.name,bytes}));}
export function qoiCombinedInputSeekCases(start:string,pixel:'rgb24'|'rgba'):QoiCliCase[]{return qoiInputSeekCliCases(start,pixel).map(row=>({...row,name:'combined '+row.name,before:[...row.before,'-r','7/3','-t','0.8'],after:['-r','5','-ss','0.1','-t','0.5',...row.after]}));}
export function qoiMixedInputSeekCases(flags:readonly boolean[],start:string):QoiCliCase[]{return qoiMixedTimeCliCases(flags,'0').map(row=>({...row,nativeFile:true,name:JSON.stringify({mixedInputSeek:flags,start,base:row.name}),before:[...row.before,'-ss',start]}));}

export function qoiRawProbeSeekCase(rate:string):QoiCliCase{const bytes=Uint8Array.from(Array.from({length:48},(_,i)=>Array.from(qoiVisible(qoiFrame('rgba',3,5,qoiPatterns[i%qoiPatterns.length]!)))).flat()),row=qoiRawCliCases('rgba',true).find(row=>row.name.includes('25 framecrc framesnull bitexacttrue'))!,before=[...row.before];before.splice(before.indexOf('-framerate'),2);return {...row,nativeFile:true,name:'raw stream-info failed seek rate'+rate,bytes,before:[...before,'-r',rate,'-ss','-1']};}

export function qoiInvalidInputSeekCases():QoiCliCase[]{return [['-ss','bad'],['-ss','NaN'],['-ss','0.2','-to','0.1']].flatMap(options=>['qoi_pipe','image2pipe','rawvideo','auto'].map(inputFormat=>{const row=qoiInputSeekCliCases('0','rgba').find(row=>{const p=(JSON.parse(row.name) as {base:{inputFormat:string;codec:string;format:string;limit:number}}).base;return p.inputFormat===inputFormat&&p.codec==='qoi'&&p.format==='framecrc'&&p.limit===2;})!;return {...row,name:JSON.stringify({invalidInputSeek:options,inputFormat}),before:[...row.before.slice(0,-2),...options]};}));}

export const qoiTimestampOptions=[['-copyts'],['-copyts','-start_at_zero'],['-copyts','-nocopyts'],['-start_at_zero','-copyts','-nostart_at_zero'],['-start_at_zero']] as const;
export function qoiTimestampCliCases(flags:readonly string[],seek:string|null,timed:boolean):QoiCliCase[]{return (seek===null?qoiOutputClockCliCases([],'rgba'):qoiInputSeekCliCases(seek,'rgba')).map(row=>({...row,name:JSON.stringify({timestampFlags:flags,seek,timed,base:row.name}),before:[...flags,...row.before,...(timed?['-t','0.08']:[])],after:[...(timed?['-ss','0.02','-t','0.06','-r','50']:[]),...row.after]}));}

export function qoiLongTimestampCases(flags:readonly string[]):QoiCliCase[]{return qoiLargeInputSeekCases('0.04','rgba').filter(row=>{const p=(JSON.parse(row.name.slice(6)) as {base:{format:string;limit:number}}).base;return p.format==='framecrc'&&p.limit===2;}).map(row=>({...row,name:'timestamp '+flags.join(' ')+' '+row.name,before:[...flags,...row.before,'-t','0.12'],after:['-ss','0.04','-t','0.1','-r','50',...row.after]}));}
