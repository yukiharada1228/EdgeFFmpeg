import {it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {openQoiStream} from '@edge-ffmpeg/containers';
import {qoiOptions,qoiFrame} from '../helpers/qoi-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each(['25','30000/1001','7'])('matches Native QOI packet framing clocks and hashes at %s fps with bounded reads',async text=>{
 const [num,den='1']=text.split('/'),rate={num:BigInt(num!),den:BigInt(den)},parts=['random','black','palette'].map((pattern,i)=>encodeQoi(qoiFrame(i===1?'rgb24':'rgba',i===1?63:3,i===1?2:5,pattern),qoiOptions).data),input=Uint8Array.from(parts.flatMap(p=>Array.from(p)));
 const native=spawnSync('.build/reference/ffprobe',['-v','error','-f','qoi_pipe','-framerate',text,'-show_packets','-show_entries','packet=pts,dts,duration,size,data_hash','-show_data_hash','sha256','-of','json','pipe:0'],{input,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);const expected=(JSON.parse(String(native.stdout)) as {packets:{pts:number;dts:number;duration:number;size:string;data_hash:string}[]}).packets;
 for(const page of [1,7,8,31,65536]){const result=[];for await(const packet of openQoiStream({size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,13));}},{frameRate:rate,maxReadBytes:page,maxPacketBytes:1048576})){result.push({pts:Number(packet.pts),dts:Number(packet.dts),duration:Number(packet.duration),size:String(packet.data.length),data_hash:'SHA256:'+createHash('sha256').update(packet.data).digest('hex')});expect(packet.timeBase).toEqual({num:rate.den,den:rate.num});}expect(result).toEqual(expected);expect(result).toHaveLength(3);}
});
