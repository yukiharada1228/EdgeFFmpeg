import {open,readFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
/** Node-only trusted loader. Bounded reads precede hashing and compilation. */
async function loadPngModule(path,kind,label){
 const lock=JSON.parse(await readFile(resolve(import.meta.dirname,`../codecs/${kind}/inputs.json`),'utf8'));
 if(!Number.isSafeInteger(lock.wasmBytes)||lock.wasmBytes<8||lock.wasmBytes>1048576||!(/^[a-f0-9]{64}$/).test(lock.wasmSha256))throw Error(`Invalid pinned PNG ${label} module identity`);
 const handle=await open(resolve(path),constants.O_RDONLY|constants.O_NONBLOCK);
 try{
  const info=await handle.stat();if(!info.isFile()||info.size!==lock.wasmBytes)throw Error(`Invalid PNG ${label} module file size`);
  const storage=Buffer.alloc(lock.wasmBytes+1);let length=0;
  while(length<storage.length){const row=await handle.read(storage,length,storage.length-length,length);if(row.bytesRead===0)break;length+=row.bytesRead;}
  const bytes=storage.subarray(0,length);
  if(length!==lock.wasmBytes||createHash('sha256').update(bytes).digest('hex')!==lock.wasmSha256)throw Error(`PNG ${label} module differs from pinned verified codec`);
  return await WebAssembly.compile(bytes);
 }finally{await handle.close();}
}

export const loadPngZlibModule=path=>loadPngModule(path,'zlib','zlib');
export const loadPngMetadataModule=path=>loadPngModule(path,'zlib-metadata','metadata');
