import {bmpThreadCases} from './bmp-thread-cases.js';
import {imageDecoderThreadCases} from './image-decoder-thread-cases.js';
import {pngColorSequenceCases} from './png-color-decode-cases.js';
export interface ImageEncoderThreadCase {name:string;codec:string;outputCodec:string;options:string[];bytes:Uint8Array}
const options=imageDecoderThreadCases.filter(row=>row.codec==='pbm'&&row.outputCodec==='rawvideo'&&!row.name.startsWith('pbm/bounds/'));
export const imageEncoderThreadCases:ImageEncoderThreadCase[]=['png','qoi','pbm'].flatMap(codec=>options.flatMap(option=>[codec,'rawvideo','copy'].map(outputCodec=>({name:codec+'/'+outputCodec+'/'+option.name,codec,outputCodec,options:option.options,bytes:codec==='png'?pngColorSequenceCases.find(row=>row.name==='rotating-gamma threads1')!.bytes:imageDecoderThreadCases.find(row=>row.codec===codec)!.bytes}))));
for(const value of ['max','default','min','none','all','2147483647','2147483647.00001'])for(const outputCodec of ['pbm','copy'])imageEncoderThreadCases.push({name:'pbm/bounds/'+outputCodec+'/'+value,codec:'pbm',outputCodec,options:['-threads',value],bytes:imageDecoderThreadCases.find(row=>row.codec==='pbm')!.bytes});
for(const codec of ['png','qoi','pbm'])for(const count of ['2','-1','bad'])for(const tail of [['-frames:v','0'],['-ss','100']])imageEncoderThreadCases.push({name:`${codec}/empty/${count}/${tail.join('-')}`,codec,outputCodec:codec,options:['-threads',count,...tail],bytes:imageEncoderThreadCases.find(row=>row.codec===codec)!.bytes});
for(const codec of ['png','qoi','pbm']){
 const bytes=imageEncoderThreadCases.find(row=>row.codec===codec)!.bytes;
 imageEncoderThreadCases.push({name:codec+'/replace-encoder-with-copy',codec,outputCodec:codec,options:['-threads','bad','-c:v','copy'],bytes},{name:codec+'/replace-copy-with-encoder',codec,outputCodec:'copy',options:['-threads','bad','-c:v',codec],bytes});
}

for(const codec of ['png','qoi','pbm','bmp'])for(const count of ['64','65','512'])for(const outputCodec of [codec,'rawvideo','copy'])imageEncoderThreadCases.push({name:`${codec}/encoder-cap/${outputCodec}/${count}`,codec,outputCodec,options:['-threads',count],bytes:codec==='bmp'?bmpThreadCases[0]!.bytes:imageEncoderThreadCases.find(row=>row.codec===codec)!.bytes});
for(const codec of ['png','qoi','pbm','bmp'])for(const outputCodec of [codec,'rawvideo'])for(const tail of [['-frames:v','0'],['-ss','100']])imageEncoderThreadCases.push({name:`${codec}/encoder-cap-empty/${outputCodec}/${tail.join('-')}`,codec,outputCodec,options:['-threads','65',...tail],bytes:imageEncoderThreadCases.find(row=>row.codec===codec)!.bytes});
