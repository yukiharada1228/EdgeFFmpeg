import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {inflateSync} from 'node:zlib';
import {decodePng,encodePng} from '@edge-ffmpeg/avcodec';
import type {PngIccProfile} from '@edge-ffmpeg/avcodec';
import {rows,annotate,iccp,payload} from '../../tools/differential-runner/png-icc/fixtures.mjs';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {expectPngColor} from '../helpers/png-color-native.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
let binary='',root='';const metadataModule=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'));
beforeAll(()=>{binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-icc-decode-'));});
afterAll(()=>{try{verifyPngFilterReference();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const encodeBoundaries=[65534,65535,65536,131070,1048575,1048576,1048577,2097153].flatMap(size=>[-1,0,1,6,9].map(level=>({name:`encode-boundary${size}/level${level}`,bytes:annotate([iccp(payload(size))]),after:['-compression_level',String(level)]})));
const seededColors=[0,3].flatMap(size=>[[9,16],[1,13],[22,18],[2,2],[2,8]].map(seed=>({name:`seeded${size}/${seed.join('-')}`,bytes:annotate([iccp(payload(size))]),after:[],seed})));
it.each([...rows.filter(row=>!row.name.startsWith('sequence-')),...encodeBoundaries,...seededColors])('matches actual Native PNG ICC decode $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const seed=('seed' in row?row.seed:[2,2]) as number[],before=['-threads:v','1','-color_primaries',String(seed[0]),'-color_trc',String(seed[1]),'-f','png_pipe'],native=spawnSync(binary,['-v','error','-cpuflags','0',...before,'-i',input,'-frames:v','1','-c:v','png',...row.after,'-f','image2pipe','pipe:1'],{timeout:15000,maxBuffer:8388608});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();
 const pending=decodePng({data:row.bytes,streamIndex:0,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},{metadataModule,colorState:{colorPrimaries:seed[0]!,colorTransfer:seed[1]!,gamma:0},maxPacketBytes:8388608,maxFrameBytes:8388608,maxInflatedBytes:8388608,maxResidentBytes:33554432});
 if(native.status!==0){await expect(pending).rejects.toThrow();return;}const frame=await pending;
 const probe=spawnSync(join(dirname(binary),'ffprobe'),['-v','error',...before,'-show_entries','frame=color_primaries,color_transfer,color_space,color_range:frame_tags=gamma:frame_side_data=side_data_type,name,size','-of','json',input],{timeout:15000,maxBuffer:4194304});expect(probe.status,String(probe.stderr)).toBe(0);const probed=JSON.parse(String(probe.stdout)).frames[0];expectPngColor(frame.metadata,probed);
 const side=probed.side_data_list?.find((value:{side_data_type:string})=>value.side_data_type==='ICC profile'),icc=frame.metadata.iccProfile as PngIccProfile|undefined;
 const levelAt=row.after.indexOf('-compression_level'),compressionLevel=levelAt<0?-1:Number(row.after[levelAt+1]);const encoded=await encodePng(frame,{module,metadataModule,compressionLevel,maxFrameBytes:8388608,maxPacketBytes:8388608,reserveExternalMemory:()=>()=>{}});expect(Buffer.from(encoded.data),row.name).toEqual(native.stdout);
 if(!side){expect(icc).toBeUndefined();return;}expect(icc).toBeDefined();expect(icc!.data.length).toBe(side.size);let expected=new Uint8Array();
 for(let at=8;at<native.stdout.length;){const size=native.stdout.readUInt32BE(at);if(native.stdout.subarray(at+4,at+8).toString()==='iCCP'){const body=native.stdout.subarray(at+8,at+8+size),zero=body.indexOf(0);expected=new Uint8Array(inflateSync(body.subarray(zero+2)));const name=icc!.name.length?icc!.name:Buffer.from('icc');expect(Buffer.from(name)).toEqual(body.subarray(0,zero));}at+=size+12;}
 expect(icc!.data).toEqual(expected);
},20000);
