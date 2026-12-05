import {it,expect,beforeAll,afterAll} from 'vitest';
import {qoiNativeCommand} from '../helpers/qoi-native.js';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {imageDecoderThreadCases} from '../helpers/image-decoder-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(imageDecoderThreadCases)('matches Native decoder thread AVOptions $name',async row=>{
 const before=['-f','image2pipe','-c:v',row.codec,...row.options],after=[...(row.selection??[]),'-c:v',row.outputCodec,...(row.outputCodec==='rawvideo'?['-pix_fmt','rgb24','-f','rawvideo']:['-f','image2pipe'])],native=qoiNativeCommand({name:row.name,bytes:row.bytes,before,after,nativeFile:row.options.includes('-ss')});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(committed).toBe(true);expect(Buffer.concat(parts)).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},20000);
