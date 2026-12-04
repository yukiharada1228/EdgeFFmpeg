import {pbmCase} from './pbm-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export function pbmRateConversionCases(rate:string):PbmCliCase[]{
 const bytes=Buffer.concat([0,1,3,7,9].map(i=>pbmCase(9,9,i).data)),rows:PbmCliCase[]=[],profiles=[{input:[],output:[]},{input:['-t','0.12'],output:['-r','50','-frames:v','3']},{input:['-to','0.2'],output:['-ss','0.04','-t','0.08','-enc_time_base','1/1000','-fps_mode','passthrough']}];
 for(const format of ['image2pipe','pbm_pipe'])for(const seek of ['-0.04','0','0.04'])for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])for(const [profile,selection]of profiles.entries())for(const target of ['monow','rgb8','pbm'])for(const scalar of [false,true])for(const mux of ['image2pipe','framecrc'])rows.push({name:`PBM rate conversion ${rate} ${format} seek${seek} ${timestamp.join(',')} p${profile} ${target} scalar${scalar} ${mux}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),...timestamp,'-f',format,'-c:v','pbm','-framerate','25','-r',rate,'-ss',seek,...selection.input],after:['-c:v',target==='pbm'?'pbm':'rawvideo','-pix_fmt',target==='pbm'?'monow':target,'-vf','hflip,scale=7:11,format=rgb8,format=gray,scale=9:5',...selection.output,'-bitexact','-f',mux]});
 return rows;
}
