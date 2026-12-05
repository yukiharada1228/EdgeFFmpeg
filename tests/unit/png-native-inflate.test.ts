import {it,expect,vi} from 'vitest';
import {deflateSync,constants} from 'node:zlib';
import {decodePng,PngDataError} from '@edge-ffmpeg/avcodec';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {rewritePng,nativeInflatePacket,acceptedInflateKinds,rejectedInflateKinds} from '../helpers/png-native-inflate-cases.js';
const options={maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304},packet=(data:Uint8Array)=>({streamIndex:0,data,pts:9n,dts:9n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
const profiles=[{name:'stored',level:0},{name:'fixed',strategy:constants.Z_FIXED},{name:'dynamic',level:9}];
it.each(pngFormats.flatMap(([type,depth])=>[0,1].flatMap(interlace=>profiles.map(profile=>({name:`${type}/${depth}/${interlace}/${profile.name}`,type,depth,interlace,profile})))))('matches strict independent inflation with owned native $name',async row=>{
 const good=pngCase(31,17,row.depth,row.type,row.interlace,4,[0,2,3].includes(row.type)&&!(row.type===0&&row.depth===1),7,true,3).data,data=rewritePng(good,raw=>deflateSync(raw,row.profile));const expected=await decodePng(packet(data),options),spy=vi.spyOn(globalThis,'DecompressionStream');try{const actual=await decodePng(packet(data),{...options,nativeInflate:true});expect(actual).toEqual(expected);expect(actual.planes[0]).not.toBe(expected.planes[0]);expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
});
it('uses actual dynamic Huffman blocks and wraps the 32 KiB history',async()=>{
 const data=rewritePng(pngCase(129,129,8,6,0,4,false,1,false,2).data,raw=>{const compressed=deflateSync(raw,{level:9});expect((compressed[2]!>>>1)&3).toBe(2);return compressed;});expect(await decodePng(packet(data),{...options,nativeInflate:true})).toEqual(await decodePng(packet(data),options));
});
it.each(acceptedInflateKinds)('restores every visible pixel with Native complete %s input',async kind=>{const expected=await decodePng(packet(nativeInflatePacket('V')),options),actual=await decodePng(packet(nativeInflatePacket(kind)),{...options,nativeInflate:true});expect(actual).toEqual(expected);});
it.each(rejectedInflateKinds)('classifies late Native %s data failure after owned validation',async kind=>{await expect(decodePng(packet(nativeInflatePacket(kind)),{...options,nativeInflate:true})).rejects.toBeInstanceOf(PngDataError);await expect(decodePng(packet(nativeInflatePacket(kind)),{...options,nativeInflate:true,maxFrameBytes:1})).rejects.not.toBeInstanceOf(PngDataError);});
it('refuses incomplete visible pixels and bounds ignored expanded output',async()=>{
 const short=rewritePng(nativeInflatePacket('V'),raw=>deflateSync(raw.slice(0,-1)));await expect(decodePng(packet(short),{...options,nativeInflate:true})).rejects.toThrow('Truncated PNG scanline');
 const extra=nativeInflatePacket('extra');await expect(decodePng(packet(extra),{...options,nativeInflate:true,maxInflatedBytes:20})).rejects.toThrow('budget');
 const controller=new AbortController();controller.abort(new Error('stop-native-inflate'));await expect(decodePng(packet(extra),{...options,nativeInflate:true,signal:controller.signal})).rejects.toThrow('stop-native-inflate');
});
it('accounts for fixed decoder working state when a caller requests tiny chunks',async()=>{const data=nativeInflatePacket('V');await expect(decodePng(packet(data),{...options,nativeInflate:true,maxDecompressionChunkBytes:1,maxResidentBytes:1000})).rejects.toThrow('budget');await expect(decodePng(packet(data),{...options,nativeInflate:'yes'} as unknown as Parameters<typeof decodePng>[1])).rejects.toThrow('stream limits');});
