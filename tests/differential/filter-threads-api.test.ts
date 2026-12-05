import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {threadApiCases} from '../helpers/filter-thread-cases.js';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {runThreadApi} from '../helpers/filter-thread-api.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const arithmetic=referencePixelArithmetic();beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(threadApiCases)('matches Native threaded API $name',async row=>{
 const one=pngEncoderWire(pngEncoderFrame(row.source,row.width,row.height)),bytes=Uint8Array.from([...one,...one]),native=spawnSync('.build/reference/ffmpeg',['-v','error','-filter_threads',String(row.threads),...(row.scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',row.source,'-video_size',`${row.width}x${row.height}`,'-i','pipe:0','-vf',row.description??'null','-c:v','rawvideo','-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{input:bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(await runThreadApi({...row,bytes,arithmetic:row.scalar?'scalar':arithmetic}))).toEqual(native.stdout);
},20000);
