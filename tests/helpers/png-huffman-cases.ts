import {inflateSync} from 'node:zlib';
import {pngCase,pngChunk,joinPngChunks} from './png-cases.js';
class Bits {values:number[]=[];put(value:number,n:number){for(let i=0;i<n;i++)this.values.push((value>>>i)&1);}code(value:number,n:number){for(let i=n-1;i>=0;i--)this.values.push((value>>>i)&1);}bytes(){const bytes=new Uint8Array(Math.ceil(this.values.length/8));this.values.forEach((bit,i)=>{bytes[i>>>3]=bytes[i>>>3]!|(bit<<(i&7));});return bytes;}}
const order=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
export const huffmanKinds=['count31','count32','codes-eof','codes-bit','codes-full','distance-eof','distance-bit','repeat-eof','repeat-bit','oversubscribed','incomplete','overflow','missing-end','too-far','literal286','distance30'];
export const huffmanAccepted=['codes-eof','codes-bit','distance-eof','repeat-eof'];
function dynamic(bits:Bits,literals:number,distances:number,lengths:number[]){bits.put(1,1);bits.put(2,2);bits.put(literals-257,5);bits.put(distances-1,5);bits.put(lengths.length-4,4);for(const n of lengths)bits.put(n,3);}
function emptyFixed(bits:Bits){bits.put(0,1);bits.put(1,2);bits.code(0,7);}
export function huffmanPacket(kind:string,alpha=false,seed=0){const good=pngCase(3,2,8,alpha?6:2,0,0,false,65536,false,seed).data;if(kind==='V')return good;const view=new DataView(good.buffer),length=view.getUint32(33),raw=inflateSync(good.slice(41,41+length)),bits=new Bits();
 if(kind.startsWith('count')){bits.put(1,1);bits.put(2,2);bits.put(0,5);bits.put(kind==='count31'?30:31,5);bits.put(0,4);}
 else if(kind.startsWith('codes-')){bits.put(0,1);bits.put(1,2);bits.code(400,9);bits.code(0,7);dynamic(bits,257,1,[0,0,0,0]);}
 else if(kind.startsWith('distance-')){emptyFixed(bits);const lengths=order.slice(0,18).map(n=>n===18?1:n===0||n===1?2:0);dynamic(bits,258,1,lengths);bits.code(0,1);bits.put(127,7);bits.code(0,1);bits.put(107,7);bits.code(3,2);bits.code(3,2);bits.code(2,2);bits.code(1,1);}
 else if(kind.startsWith('repeat-')){emptyFixed(bits);dynamic(bits,257,1,[1,0,0,1]);bits.code(1,1);}
 else if(kind==='oversubscribed')dynamic(bits,257,1,[1,1,1,0]);
 else if(kind==='incomplete')dynamic(bits,257,1,[0,0,0,2]);
 else if(kind==='overflow'||kind==='missing-end'){dynamic(bits,257,1,[0,0,1,1]);bits.code(1,1);bits.put(127,7);bits.code(1,1);bits.put(kind==='overflow'?127:109,7);}
 else{bits.put(1,1);bits.put(1,2);if(kind==='literal286')bits.code(198,8);else{bits.code(1,7);bits.code(kind==='distance30'?30:29,5);if(kind==='too-far')bits.put(8191,13);}}
 if(kind.endsWith('-eof')&&bits.values.length%8!==0)throw Error('EOF fixture must end exactly at its unresolved code');const tail=bits.bytes(),payload=Uint8Array.from([120,1,0,raw.length&255,raw.length>>>8,(~raw.length)&255,((~raw.length)>>>8)&255,...raw,...tail,...(kind==='codes-full'?new Uint8Array(33):kind.endsWith('-bit')?[0]:[])]);
 return joinPngChunks([pngChunk('IHDR',good.slice(16,29)),...Array.from(payload,byte=>pngChunk('IDAT',Uint8Array.of(byte))),pngChunk('IEND',new Uint8Array())]);
}
interface Case {name:string;bytes:Uint8Array;before:string[];after:string[];output?:boolean}
function row(kind:string,pattern:string,alpha:boolean,codec:string,policy:string,format:string):Case{return {name:`${alpha?'rgba':'rgb'}/${kind}/${pattern}/${codec}/${policy}/${format}`,bytes:Uint8Array.from([...pattern].flatMap((c,i)=>Array.from(huffmanPacket(c==='V'?'V':kind,alpha,i)))),before:[...(policy==='xerror'?['-xerror']:policy==='default'?[]:['-max_error_rate',policy==='rate0'?'0':'1']),'-f','image2pipe','-c:v','png'],after:['-c:v',codec,'-f',format]};}
export const pngHuffmanCases:Case[]=[];
for(const kind of huffmanKinds)for(const pattern of ['B','BV','VBV','VBB'])for(const codec of ['rawvideo','png','copy'])for(const policy of ['default','xerror','rate0','rate1'])for(const format of ['framecrc','image2pipe'])pngHuffmanCases.push(row(kind,pattern,false,codec,policy,format));
for(const kind of huffmanKinds)for(const pattern of ['B','VBV'])for(const codec of ['rawvideo','png'])for(const policy of ['default','xerror'])for(const format of ['framecrc','image2pipe'])pngHuffmanCases.push(row(kind,pattern,true,codec,policy,format));
