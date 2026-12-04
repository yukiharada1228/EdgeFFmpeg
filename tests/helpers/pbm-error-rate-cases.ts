import type {PbmCliCase} from './pbm-cli-cases.js';
import {pbmDecodeRecoveryCases} from './pbm-decode-recovery-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export const pbmErrorRateValues=['',' ',' 0.5','0.5 ','0','-0','-1','0.66666665','0.66666666','0.66666667','0.59999999','0.60000001','0.75','1','2','nan','NaN(foo)','nan(a-b)','nan(a b)','nan(()','nan(あ)','nan(())','inf','-Infinity','1e1000','1/2','PI','1k','1Ki','500m','512mi','0.0625B','-20dB','0x1p-1','+0x1p-1',' 0x1p-1','+0x1.555556p-1','0x10','0x100000000000000000000','1E','1EB','0x','+.5','--1'];
export function pbmErrorRateCases(value:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const name of ['V','BBV','BBBV','B','GAPS'])for(const base of pbmDecodeRecoveryCases(name).filter(row=>row.name.includes('xerrorfalse limitnull')&&!row.name.includes('image2pipe')))rows.push({...base,name:base.name+' error-rate '+JSON.stringify(value),before:['-max_error_rate',value,...base.before]});return rows;
}
export function pbmErrorRateScopeCases():PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const value of ['-1','nan','0','1']){
  const base=pbmDecodeRecoveryCases('BBBV').find(row=>row.name.includes('framecrc xerrorfalse limitnull rawvideo'))!;for(const prefix of [['-xerror'],['-xerror','-noxerror'],[]])rows.push({...base,name:base.name+' precedence '+value+' '+prefix.join(','),before:['-max_error_rate',value,...prefix,...base.before]});
  rows.push({...base,name:'copy ignores valid error-rate '+value,before:['-max_error_rate',value,...base.before],after:['-c:v','copy','-bitexact','-f','framecrc']});
  rows.push({name:'raw encoder error-rate '+value,bytes:pngEncoderWire(pngEncoderFrame('monow',9,9,false,0)),before:['-max_error_rate',value,'-f','rawvideo','-pixel_format','monow','-video_size','9x9'],after:['-c:v','pbm','-bitexact','-f','framecrc']});
 }return rows;
}
