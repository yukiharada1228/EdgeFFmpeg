import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {openPbmStream} from '@edge-ffmpeg/containers';
import {pbmCase} from '../helpers/pbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each([[1,1,3],[9,9,169],[64,33,9],[137,33,9]] as const)('preserves Native PBM parser packet positions across semantic chunks at %ix%i with %i frames',async(width,height,count)=>{
 const binary=Buffer.concat(Array.from({length:count},(_,i)=>pbmCase(width,height,i).data));
 for(const bytes of [binary,Buffer.concat([Buffer.from('xx'),binary]),Buffer.concat([binary,Buffer.from('P4\n9 9\n')])]){
  const native=spawnSync('.build/reference/ffprobe',['-v','error','-f','pbm_pipe','-show_packets','-show_entries','packet=pts,pos,size,data_hash','-show_data_hash','md5','-of','json','pipe:0'],{input:bytes,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);const expected=(JSON.parse(String(native.stdout)) as {packets:{pts:number;pos?:string;size:string;data_hash:string}[]}).packets.map(p=>({pts:String(p.pts),position:p.pos??'-1',size:Number(p.size),hash:p.data_hash}));
  for(const maximum of [3,17,4096]){const stream=openPbmStream({size:BigInt(bytes.length),async readAt(at,length){return bytes.slice(Number(at),Number(at)+Math.min(maximum,length));}},{parserMode:'native',frameRate:{num:25n,den:1n},maxReadBytes:maximum,maxPacketBytes:65536,maxFrames:4096}),actual=[];for await(const packet of stream)actual.push({pts:String(packet.pts),position:String(stream.packetPosition),size:packet.data.length,hash:'MD5:'+createHash('md5').update(packet.data).digest('hex')});expect(actual,JSON.stringify({width,height,count,maximum,bytes:bytes.length,native:String(native.stdout).slice(0,500),stderr:String(native.stderr).slice(0,500)})).toEqual(expected);}
 }
},60000);
