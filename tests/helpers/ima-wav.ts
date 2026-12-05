import {chunk,riff} from './wav.js';
export function imaWav(bits:2|3|4|5=4,channels=1,blocks=2,fact?:number,tail=0){
 const group=[4,12,4,20][bits-2]!,samples=1+3*[16,32,8,32][bits-2]!,align=channels*(4+3*group),data=new Uint8Array(blocks*align+tail);
 for(let at=0;at<data.length;at+=align)for(let c=0;c<channels;c++)if(at+c*4+4<=data.length){new DataView(data.buffer).setInt16(at+c*4,c?-1234:1234,true);data[at+c*4+2]=44;}
 const format=new Uint8Array(20),view=new DataView(format.buffer);view.setUint16(0,17,true);view.setUint16(2,channels,true);view.setUint32(4,8000,true);view.setUint32(8,Math.floor(8000*align/samples),true);view.setUint16(12,align,true);view.setUint16(14,bits,true);view.setUint16(16,2,true);view.setUint16(18,samples,true);
 const facts=new Uint8Array(4);new DataView(facts.buffer).setUint32(0,fact??blocks*samples,true);
 return {bytes:riff([chunk('fmt ',format),chunk('fact',facts),chunk('data',data)]),samples,align,data};
}
