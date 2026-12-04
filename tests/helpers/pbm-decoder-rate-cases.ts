import type {PbmCliCase} from './pbm-cli-cases.js';
const frame=(i:number)=>Buffer.concat([Buffer.from('P4\n9 3\n'),Buffer.alloc(6,i*37)]);
export function pbmDecoderRateBasicCases(format:string):PbmCliCase[]{
 const bytes=Buffer.concat(Array.from({length:6},(_,i)=>frame(i))),rows:PbmCliCase[]=[];
 for(const options of [[],['-r','10'],['-framerate','50','-r','10'],['-r','10','-framerate','50'],['-r:v:0','30000/1001'],['-r','10','-r:v','50'],['-r','not-a-rate','-r:v','10'],['-r','10','-r:a','50'],['-r:v:1','10'],['-r:V:00','10'],['-r:0x0','10'],['-r:v','10','-r:0','50']])for(const seek of [[],['-ss','0.04'],['-ss','-0.04']])for(const timestamp of [[],['-copyts']])rows.push({name:`PBM decoder rate ${format} ${options.join(',')} ${seek.join(',')} ${timestamp.join(',')}`,bytes,before:[...timestamp,'-f',format,'-c:v','pbm',...options,...seek],after:['-c:v','rawvideo','-bitexact','-f','framecrc']});
 return rows;
}
export function pbmDecoderRateCases(format:string,rate:string,policies=false):PbmCliCase[]{
 const clean=Buffer.concat(Array.from({length:8},(_,i)=>frame(i))),damaged=Buffer.concat([frame(0),Buffer.from('xx'),frame(1),frame(2),frame(3)]),invalid=Buffer.from('P4\n9 3\n'),rows:PbmCliCase[]=[];
 for(const sourceRate of policies?[[]]:[[],['-framerate','50']])for(const seek of [[],['-ss','0.04'],['-ss','-0.04']])for(const flags of policies?[[],['-xerror'],['-max_error_rate','1'],['-max_error_rate','0'],['-max_error_rate','-1']]:[[],['-copyts']])for(const profile of policies?[0,2,3]:[0,1,2,3,4,5])for(const [kind,bytes]of [['clean',clean],['damaged',damaged],['invalid',invalid]] as const){
  const inputTime=profile===1?['-t','0.12']:profile===2?['-to','0.08']:[],output=profile===0?[]:profile===1?['-ss','0.04','-t','0.1']:profile===2?['-frames:v','0']:profile===3?['-r','50','-frames:v','3']:profile===4?['-fps_mode','passthrough','-enc_time_base','demux']:['-fps_mode','passthrough','-enc_time_base','filter'];
  rows.push({name:`PBM decoder rate ${format} ${rate} ${sourceRate.join(',')} ${seek.join(',')} ${flags.join(',')} profile${profile} ${kind}`,bytes,before:[...flags,'-f',format,'-c:v','pbm',...sourceRate,'-r',rate,...seek,...inputTime],after:['-c:v','rawvideo','-pix_fmt','monow',...output,'-bitexact','-f','framecrc']});
 }
 return rows;
}
