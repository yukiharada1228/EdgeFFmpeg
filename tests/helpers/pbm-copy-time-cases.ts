import {pbmDecodeRecoveryCases} from './pbm-decode-recovery-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export const pbmCopyTimeNames=['V','GAPS','BBBV','B','TRUNC'] as const;
export const pbmCopyTimeRates=['25','30000/1001','7/3','1000','500001/1000001'] as const;
export function pbmCopyTimeCases(name:string,rate:string,muxes:readonly string[]=['framecrc','rawvideo']):PbmCliCase[]{
 const bytes=pbmDecodeRecoveryCases(name)[0]!.bytes,rows:PbmCliCase[]=[],profiles=[{input:[],output:[]},{input:['-ss','0'],output:[]},{input:['-ss','0.04'],output:[]},{input:['-ss','-0.04'],output:['-ss','0']},{input:['-t','0'],output:[]},{input:['-t','0.001'],output:[]},{input:['-t','0.08'],output:['-ss','0.04']},{input:['-to','0.12'],output:['-t','0.04']},{input:['-ss','0.04','-t','0.08'],output:['-ss','0.04','-to','0.12']},{input:['-ss','0.06','-to','0.2'],output:['-ss','-0.04','-t','0.08']},{input:[],output:['-ss','0.019','-to','0.1']},{input:['-ss','1'],output:[]}];
 for(const format of ['image2pipe','pbm_pipe'])for(const [profile,selection]of profiles.entries())for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])for(const mux of muxes)for(const frames of [null,0,1,2])rows.push({name:`PBM copy time ${name} rate${rate} ${format} p${profile} ${timestamp.join(',')} ${mux} frames${frames}`,bytes,before:[...timestamp,'-f',format,'-c:v','pbm','-framerate',rate,...selection.input],after:['-c:v','copy',...selection.output,...(frames===null?[]:['-frames:v',String(frames)]),'-bitexact','-f',mux]});
 return rows;
}
