import {expect,it} from 'vitest';
import {openAiff,openAu,openWav} from '@edge-ffmpeg/containers';
import {chunk,memoryInput,pcmFormat,riff} from '../helpers/wav.js';

// Whether the WAV, AIFF and AU demuxers flag global metadata (info.metadata), which the PCM backend refuses for every
// muxer that writes tags (WAV, AIFF, AU, Matroska, ...). Each expectation restates the pinned demuxer independently.
const latin=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
const cat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
const info=(...entries:[string,string][])=>cat(latin('INFO'),...entries.map(([key,value])=>chunk(key,latin(value))));
async function wavFlag(...extra:Uint8Array[]){const bytes=riff([chunk('fmt ',pcmFormat()),...extra,chunk('data',new Uint8Array(4))]);return (await openWav(memoryInput(bytes),{maxReadBytes:64})).info.metadata===true;}

it('flags WAV inputs whose chunks wavdec exports as global metadata, but not an ISFT-only INFO list',async()=>{
 expect(await wavFlag()).toBe(false);
 expect(await wavFlag(chunk('JUNK',new Uint8Array(6)),chunk('PAD ',new Uint8Array(2)))).toBe(false);
 // ISFT becomes "encoder", which libavformat/mux.c replaces (or deletes under bitexact) on every output.
 expect(await wavFlag(chunk('LIST',info(['ISFT','Lavf63.1.102'])))).toBe(false);
 expect(await wavFlag(chunk('list',info(['ISFT','x'])))).toBe(false);
 // Zero-code INFO entries are skipped by ff_read_riff_info.
 expect(await wavFlag(chunk('LIST',cat(latin('INFO'),new Uint8Array(8),chunk('ISFT',latin('y')))))).toBe(false);
 expect(await wavFlag(chunk('LIST',info()))).toBe(false);
 for(const key of ['INAM','IART','ICMT','ICOP','ICRD','IGNR','IPRD','IPRT','ILNG','ZZZZ'])expect(await wavFlag(chunk('LIST',info(['ISFT','x'],[key,'v']))),key).toBe(true);
 expect(await wavFlag(chunk('LIST',info(['INAM',''])))).toBe(true);
 // Other lists and ancillary chunks (bext, ID3, cue) are conservatively treated as metadata.
 for(const extra of [chunk('LIST',latin('adtl')),chunk('LIST',new Uint8Array(0)),chunk('bext',new Uint8Array(602)),chunk('id3 ',latin('ID3')),chunk('cue ',new Uint8Array(4))])expect(await wavFlag(extra)).toBe(true);
 // An INFO entry whose size leaves the list is not guessed at.
 const broken=info(['ISFT','abcd']);new DataView(broken.buffer).setUint32(8,100,true);
 expect(await wavFlag(chunk('LIST',broken))).toBe(true);
});

function aiff(...extra:Uint8Array[]){
 const be=(id:string,data:Uint8Array)=>{const out=new Uint8Array(8+data.length+(data.length&1));out.set(latin(id));new DataView(out.buffer).setUint32(4,data.length,false);out.set(data,8);return out;};
 const comm=new Uint8Array(18),view=new DataView(comm.buffer);view.setUint16(0,1,false);view.setUint32(2,2,false);view.setUint16(6,16,false);view.setUint16(8,16383+12,false);view.setBigUint64(10,8000n<<51n,false);
 const chunks=[be('COMM',comm),...extra.map(data=>data),be('SSND',new Uint8Array(12))],body=cat(latin('AIFF'),...chunks);
 const out=new Uint8Array(8+body.length);out.set(latin('FORM'));new DataView(out.buffer).setUint32(4,body.length,false);out.set(body,8);
 return {bytes:out,be};
}
it('flags AIFF inputs with NAME/AUTH/(c) /ANNO/ID3 chunks, even empty ones',async()=>{
 const {be}=aiff();
 const flag=async(...extra:Uint8Array[])=>(await openAiff(memoryInput(aiff(...extra).bytes),{maxReadBytes:64})).info.metadata===true;
 expect(await flag()).toBe(false);
 expect(await flag(be('MARK',new Uint8Array(2)),be('APPL',latin('abcd')))).toBe(false);
 for(const id of ['NAME','AUTH','(c) ','ANNO','ID3 '])expect(await flag(be(id,latin('T'))),id).toBe(true);
 expect(await flag(be('NAME',new Uint8Array(0)))).toBe(true);
});

/** Naive au_read_annotation: split at NUL/newline-terminated "key=value" entries, stop at a NUL while reading a key. */
function naiveAuTags(annotation:string):string[]{
 const keys=['title','artist','album','track','genre'],stored:string[]=[];let key='',inValue=false;
 for(const c of annotation){
  if(!inValue){if(c==='\0')break;if(c==='=')inValue=true;else key+=c;continue;}
  if(c==='\0'||c==='\n'){const match=keys.find(name=>name===key.replace(/[A-Z]/g,m=>m.toLowerCase()));if(match)stored.push(match);key='';inValue=false;if(c==='\0')break;}
 }
 return stored;
}
function au(annotation:string){
 const text=latin(annotation),offset=24+text.length,bytes=new Uint8Array(offset+2),view=new DataView(bytes.buffer);
 [0x2e736e64,offset,2,2,8000,1].forEach((value,i)=>view.setUint32(i*4,value,false));bytes.set(text,24);return bytes;
}
it('flags AU inputs whose annotation stores one of the five au.c keys',async()=>{
 const cases=['\0\0\0\0\0\0\0\0','Title=T\nArtist=A\0\0\0\0','comment=zz\0\0','title=ab','title=ab\n','TRACK=1\0','x=1\ngenre=g\n','no equals\0title=x\n','\0title=x\n','title\n=x\n','album==\n','titles=x\n',
  'a=b\nc=d\ntitle=','GENRE=\0','artist=A'+'\0'.repeat(3)];
 for(const annotation of cases){
  for(const maxReadBytes of [1,3,64]){
   const input=await openAu(memoryInput(au(annotation)),{maxReadBytes});
   expect(input.info.metadata===true,JSON.stringify(annotation)).toBe(naiveAuTags(annotation).length>0);
  }
 }
 expect(naiveAuTags('Title=T\nArtist=A\0')).toEqual(['title','artist']);expect(naiveAuTags('title=ab')).toEqual([]);
 // A plain 24-byte header has no annotation to read.
 const plain=au('');expect((await openAu(memoryInput(plain),{maxReadBytes:8})).info.metadata).toBeUndefined();
});
