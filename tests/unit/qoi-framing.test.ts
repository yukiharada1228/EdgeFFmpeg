import {it,expect} from 'vitest';
import {decodeQoi,QoiError} from '@edge-ffmpeg/avcodec';
import {qoiOptions,qoiPacket} from '../helpers/qoi-cases.js';
import {qoiFramingCases} from '../helpers/qoi-framing-cases.js';
const rows=qoiFramingCases.filter(row=>row.name.endsWith('/rawvideo/image2pipe'));
it.each(rows)('keeps strict owned framing and bounded complete Native raster $name',row=>{
 expect(()=>decodeQoi(qoiPacket(row.bytes),qoiOptions)).toThrow(QoiError);
 const decoded=decodeQoi(qoiPacket(row.bytes),{...qoiOptions,nativeFraming:true}),alpha=row.name.startsWith('rgba/'),run=row.name.includes('run');
 expect(Array.from(decoded.planes[0]!)).toEqual(Array.from({length:6}).flatMap((_,i)=>run?[0,0,0,...(alpha?[255]:[])]:[20+i,40+i,60+i,...(alpha?[200+i]:[])]));
 for(const options of [{maxFrameBytes:1},{maxPacketBytes:1},{maxResidentBytes:1}])expect(()=>decodeQoi(qoiPacket(row.bytes),{...qoiOptions,...options,nativeFraming:true})).toThrow(QoiError);
});
it('refuses undefined Native RGB tail at the four-byte opcode gate',()=>{
 const row=rows.find(row=>row.name.startsWith('rgb/literal-tail/'))!,data=row.bytes.slice(0,-1);
 expect(()=>decodeQoi(qoiPacket(data),{...qoiOptions,nativeFraming:true})).toThrow('Truncated QOI raster');
});
it('keeps the Native twenty-byte floor even when a run could fill the raster',()=>{
 const row=rows.find(row=>row.name.startsWith('rgb/run-tail/'))!,data=row.bytes.slice(0,19);
 expect(()=>decodeQoi(qoiPacket(data),{...qoiOptions,nativeFraming:true})).toThrow('packet size');
});
