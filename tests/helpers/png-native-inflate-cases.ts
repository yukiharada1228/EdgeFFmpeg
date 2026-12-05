import {deflateSync,inflateSync,constants} from 'node:zlib';
import {pngCase,pngChunk,joinPngChunks} from './png-cases.js';
export function rewritePng(data:Uint8Array,change:(raw:Uint8Array,compressed:Uint8Array)=>Uint8Array,split=false){const view=new DataView(data.buffer,data.byteOffset,data.byteLength),kept:Uint8Array[]=[],parts:Uint8Array[]=[];for(let at=8;at<data.length;){const length=view.getUint32(at),end=at+length+12,type=view.getUint32(at+4);if(type===0x49444154)parts.push(data.slice(at+8,end-4));else if(type!==0x49454e44)kept.push(data.slice(at,end));at=end;}const compressed=Buffer.concat(parts),raw=inflateSync(compressed),result=change(raw,compressed);return joinPngChunks([...kept,...(split?Array.from(result,(byte)=>pngChunk('IDAT',Uint8Array.of(byte))):[pngChunk('IDAT',result)]),pngChunk('IEND',new Uint8Array())]);}
function stored(raw:Uint8Array){const n=raw.length;return Uint8Array.from([120,1,0,n&255,n>>>8,(~n)&255,((~n)>>>8)&255,...raw]);}
export const acceptedInflateKinds=['stored','fixed','level9','adler1','adler4','trailing','extra','unfinished'];
export const rejectedInflateKinds=['checksum','late-reserved','late-length'];
export function nativeInflatePacket(kind:string,seed=0,alpha=false,split=false){const good=pngCase(3,2,8,alpha?6:2,0,0,false,1,false,seed).data;if(kind==='V')return good;return rewritePng(good,(raw,compressed)=>{
 if(kind==='stored')return deflateSync(raw,{level:0});if(kind==='fixed')return deflateSync(raw,{strategy:constants.Z_FIXED});if(kind==='level9')return deflateSync(raw,{level:9});
 if(kind==='adler1'||kind==='adler4')return compressed.slice(0,kind==='adler1'?-1:-4);if(kind==='trailing')return Uint8Array.from([...compressed,19,23,29,31]);if(kind==='extra')return deflateSync(Uint8Array.from([...raw,1,2,3,4,5,6]));if(kind==='unfinished')return stored(raw);
 if(kind==='checksum'){const bad=compressed.slice();bad[bad.length-1]=bad[bad.length-1]!^1;return bad;}
 return Uint8Array.from([...stored(raw),...(kind==='late-reserved'?[7]:[1,1,0,0,0])]);
 },split);}
interface Case {name:string;bytes:Uint8Array;before:string[];after:string[];output?:boolean}
function row(kind:string,pattern:string,alpha:boolean,codec:string,policy:string,format:string):Case{return {name:`${alpha?'rgba':'rgb'}/${kind}/${pattern}/${codec}/${policy}/${format}`,bytes:Uint8Array.from([...pattern].flatMap((c,i)=>Array.from(nativeInflatePacket(c==='V'?'V':kind,i,alpha,true)))),before:[...(policy==='xerror'?['-xerror']:policy==='default'?[]:['-max_error_rate',policy==='rate0'?'0':'1']),'-f','image2pipe','-c:v','png'],after:['-c:v',codec,'-f',format]};}
export const pngNativeInflateCases:Case[]=[];
for(const alpha of [false,true])for(const kind of acceptedInflateKinds)for(const codec of ['rawvideo','png','copy'])for(const policy of ['default','xerror'])for(const format of ['framecrc','image2pipe'])pngNativeInflateCases.push(row(kind,'B',alpha,codec,policy,format));
for(const alpha of [false,true])for(const kind of rejectedInflateKinds)for(const pattern of ['V','B','VB','BV','VBV','BVB','VBB','BBV','VBVBV'])for(const codec of ['rawvideo','png','copy'])for(const policy of ['default','xerror','rate0','rate1'])for(const format of ['framecrc','image2pipe'])pngNativeInflateCases.push(row(kind,pattern,alpha,codec,policy,format));
