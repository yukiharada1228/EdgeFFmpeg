import {it,expect} from 'vitest';
import {decodePng,PngDataError} from '@edge-ffmpeg/avcodec';
import {huffmanKinds,huffmanAccepted,huffmanPacket} from '../helpers/png-huffman-cases.js';
import {pngChunk} from '../helpers/png-cases.js';
const options={nativeInflate:true,maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304},packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it.each(huffmanKinds)('owns the defined Native Huffman outcome %s',async kind=>{
 const data=huffmanPacket(kind,true);if(huffmanAccepted.includes(kind))expect(await decodePng(packet(data),options)).toEqual(await decodePng(packet(huffmanPacket('V',true)),options));else{let failure:unknown;try{await decodePng(packet(data),options);}catch(error){failure=error;}expect(failure).toBeInstanceOf(PngDataError);expect((failure as PngDataError).frameParameters).toMatchObject({width:3,height:2,pixelFormat:'rgba'});expect((failure as PngDataError).frameParameters).not.toHaveProperty('planes');}
});
it.each(huffmanKinds)('keeps budget and cancellation precedence at the Huffman boundary %s',async kind=>{
 const data=huffmanPacket(kind),controller=new AbortController();controller.abort(new Error('stop-huffman'));await expect(decodePng(packet(data),{...options,signal:controller.signal})).rejects.toThrow('stop-huffman');
 for(const limits of [{maxFrameBytes:1},{maxPacketBytes:1},{maxInflatedBytes:1},{maxResidentBytes:1}]){let failure:unknown;try{await decodePng(packet(data),{...options,...limits});}catch(error){failure=error;}expect(failure).toBeInstanceOf(Error);expect(failure).not.toBeInstanceOf(PngDataError);}
});
it.each(huffmanAccepted)('refuses undefined visible tail despite Native unfinished %s acceptance',async kind=>{
 const data=huffmanPacket(kind),header=data.slice(16,29);new DataView(header.buffer).setUint32(4,3);data.set(pngChunk('IHDR',header),8);let failure:unknown;try{await decodePng(packet(data),options);}catch(error){failure=error;}expect(failure).toBeInstanceOf(Error);expect(failure).not.toBeInstanceOf(PngDataError);expect(String(failure)).toContain('Truncated PNG scanline');
});
