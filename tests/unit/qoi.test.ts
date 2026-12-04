import {it,expect} from 'vitest';
import {encodeQoi,decodeQoi,inspectQoiHeader,QoiError} from '@edge-ffmpeg/avcodec';
import {qoiOptions,qoiFrame,qoiVisible,qoiPacket} from '../helpers/qoi-cases.js';
it('owns QOI output, ignores padded bytes and preserves copied rational timestamps',()=>{
 const frame=qoiFrame('rgba',3,5,'palette',7,true),visible=qoiVisible(frame),packet=encodeQoi(frame,qoiOptions),decoded=decodeQoi(packet,qoiOptions);
 expect(packet.pts).toBe(17n);expect(packet.dts).toBe(17n);expect(packet.duration).toBe(1n);expect(packet.flags).toBe(1);expect(decoded.pts).toEqual(frame.pts);expect(decoded.pts!.timeBase).not.toBe(frame.pts!.timeBase);expect(decoded.planes[0]).toEqual(visible);expect(inspectQoiHeader(packet.data,qoiOptions)).toMatchObject({channels:4,colorSpace:1,width:3,height:5});
 frame.planes[0]!.fill(0);packet.data.fill(0);expect(decoded.planes[0]).toEqual(visible);
});
it('covers every decoder opcode including transparent zero index and integer wrap',()=>{
 const data=new Uint8Array(14+1+4+5+1+2+1+8),v=new DataView(data.buffer);data.set([113,111,105,102]);v.setUint32(4,7);v.setUint32(8,1);data[12]=4;data.set([0,254,255,0,255,255,0,255,0,254,64,128,0,193],14);data[data.length-1]=1;
 expect(Array.from(decodeQoi(qoiPacket(data),qoiOptions).planes[0]!)).toEqual([0,0,0,0,255,0,255,0,0,255,0,254,254,253,254,254,214,221,214,254,214,221,214,254,214,221,214,254]);
});
it('rejects short rasters bad headers end markers trailing payload and overlong runs',()=>{
 const good=encodeQoi(qoiFrame('rgba',3,2,'random'),qoiOptions).data;
 const cases=[good.subarray(0,21),good.slice(),good.slice(),good.slice(),good.slice(),good.slice(),Uint8Array.from([...good.subarray(0,-8),0,...good.subarray(-8)]),Uint8Array.from([...good.subarray(0,14),253,...good.subarray(-8)])];
 cases[1]![0]=0;cases[2]![12]=2;cases[3]![13]=2;cases[4]![good.length-1]=0;new DataView(cases[5]!.buffer).setUint32(4,0);
 for(const data of cases)expect(()=>decodeQoi(qoiPacket(data),qoiOptions)).toThrow(QoiError);
 for(const n of [1,2,3,4])expect(()=>decodeQoi(qoiPacket(Uint8Array.from([...good.subarray(0,14),254,...new Uint8Array(n-1),...good.subarray(-8)])),qoiOptions)).toThrow(QoiError);
});
it('checks QOI budgets strides metadata cancellation and clocks before returning output',()=>{
 const frame=qoiFrame('rgb24',3,2,'random'),packet=encodeQoi(frame,qoiOptions),controller=new AbortController();controller.abort(new Error('stop-qoi'));
 for(const options of [{...qoiOptions,maxFrameBytes:1},{...qoiOptions,maxPacketBytes:1},{...qoiOptions,maxResidentBytes:1},{...qoiOptions,maxResidentBytes:NaN}]){expect(()=>encodeQoi(frame,options)).toThrow(QoiError);expect(()=>decodeQoi(packet,options)).toThrow(QoiError);}
 expect(()=>encodeQoi(frame,{...qoiOptions,signal:controller.signal})).toThrow('stop-qoi');expect(()=>decodeQoi(packet,{...qoiOptions,signal:controller.signal})).toThrow('stop-qoi');
 for(const value of [{...frame,pixelFormat:'bgra'},{...frame,linesizes:[8]},{...frame,planes:[new Uint8Array(17)]},{...frame,metadata:{title:'bad'}},{...frame,metadata:{colorTransfer:'srgb'}},{...frame,pts:{value:0n,timeBase:{num:0n,den:1n}}},{...frame,width:2147483647,height:2147483647}])expect(()=>encodeQoi(value,qoiOptions)).toThrow(QoiError);
 expect(()=>decodeQoi({...packet,timeBase:{num:1n,den:0n}},qoiOptions)).toThrow(QoiError);
 const exact=encodeQoi(qoiFrame('rgb24',63,1,'black'),{...qoiOptions,maxPacketBytes:24});expect(exact.data.length).toBe(24);expect(()=>encodeQoi(qoiFrame('rgb24',63,1,'black'),{...qoiOptions,maxPacketBytes:23})).toThrow('budget');
});
