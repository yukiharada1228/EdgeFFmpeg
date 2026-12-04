import {pbmDecodeRecoveryCases} from './pbm-decode-recovery-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export function pbmInputRateCases(name:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[],rates=[['-r','10'],['-r','30000/1001'],['-r:v:0','10'],['-r:a','10'],['-r','10','-r:a','20'],['-r','10','-framerate','7/3'],['-r:v:1','10'],['-r','10','-r:0','7/3'],['-r','10','-r:v:0','30000/1001','-r:a','7/3']],profiles=[{input:[],output:[]},{input:['-ss','0'],output:[]},{input:['-ss','0.04','-t','0.12'],output:['-r','50','-t','0.12']},{input:['-ss','-0.04'],output:['-ss','0.04','-t','0.08']},{input:[],output:['-enc_time_base','demux','-fps_mode','passthrough']},{input:['-ss','0.04'],output:['-enc_time_base','filter']}];
 for(const row of pbmDecodeRecoveryCases(name).filter(row=>row.name.includes('framecrc')&&row.name.includes('limitnull')))for(const format of ['image2pipe','pbm_pipe'])for(const [rateIndex,rate]of rates.entries())for(const [profileIndex,profile]of profiles.entries())for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])rows.push({...row,name:`${row.name} input-rate ${format} r${rateIndex} p${profileIndex} ${timestamp.join(',')}`,before:[...timestamp,...row.before.map((arg,index,all)=>all[index-1]==='-f'?format:arg),'-framerate','25',...rate,...profile.input],after:[...row.after,...profile.output]});
 return rows;
}
