// Independent ASF writer for differential fixtures: every object and data-packet field is explicit, so tests reach
// layouts the native asf muxer never writes (compressed payloads, fragment offsets, length-type bits, ECC, padding).
const guid=(...bytes:number[])=>Uint8Array.from(bytes);
export const G={
  header:guid(0x30,0x26,0xB2,0x75,0x8E,0x66,0xCF,0x11,0xA6,0xD9,0x00,0xAA,0x00,0x62,0xCE,0x6C),
  file:guid(0xA1,0xDC,0xAB,0x8C,0x47,0xA9,0xCF,0x11,0x8E,0xE4,0x00,0xC0,0x0C,0x20,0x53,0x65),
  stream:guid(0x91,0x07,0xDC,0xB7,0xB7,0xA9,0xCF,0x11,0x8E,0xE6,0x00,0xC0,0x0C,0x20,0x53,0x65),
  extStream:guid(0xCB,0xA5,0xE6,0x14,0x72,0xC6,0x32,0x43,0x83,0x99,0xA9,0x69,0x52,0x06,0x5B,0x5A),
  audio:guid(0x40,0x9E,0x69,0xF8,0x4D,0x5B,0xCF,0x11,0xA8,0xFD,0x00,0x80,0x5F,0x5C,0x44,0x2B),
  video:guid(0xC0,0xEF,0x19,0xBC,0x4D,0x5B,0xCF,0x11,0xA8,0xFD,0x00,0x80,0x5F,0x5C,0x44,0x2B),
  command:guid(0xC0,0xCF,0xDA,0x59,0xE6,0x59,0xD0,0x11,0xA3,0xAC,0x00,0xA0,0xC9,0x03,0x48,0xF6),
  spread:guid(0x50,0xCD,0xC3,0xBF,0x8F,0x61,0xCF,0x11,0x8B,0xB2,0x00,0xAA,0x00,0xB4,0xE2,0x20),
  noConceal:guid(0x00,0x57,0xFB,0x20,0x55,0x5B,0xCF,0x11,0xA8,0xFD,0x00,0x80,0x5F,0x5C,0x44,0x2B),
  comment:guid(0x33,0x26,0xb2,0x75,0x8E,0x66,0xCF,0x11,0xa6,0xd9,0x00,0xaa,0x00,0x62,0xce,0x6c),
  data:guid(0x36,0x26,0xb2,0x75,0x8E,0x66,0xCF,0x11,0xa6,0xd9,0x00,0xaa,0x00,0x62,0xce,0x6c),
  head1:guid(0xb5,0x03,0xbf,0x5f,0x2E,0xA9,0xCF,0x11,0x8e,0xe3,0x00,0xc0,0x0c,0x20,0x53,0x65),
  head2:guid(0x11,0xd2,0xd3,0xab,0xBA,0xA9,0xCF,0x11,0x8e,0xe6,0x00,0xc0,0x0c,0x20,0x53,0x65),
  extContent:guid(0x40,0xA4,0xD0,0xD2,0x07,0xE3,0xD2,0x11,0x97,0xF0,0x00,0xA0,0xC9,0x5E,0xA8,0x50),
  metadata:guid(0xea,0xcb,0xf8,0xc5,0xaf,0x5b,0x77,0x48,0x84,0x67,0xaa,0x8c,0x44,0xfa,0x4c,0xca),
  metadataLibrary:guid(0x94,0x1c,0x23,0x44,0x98,0x94,0xd1,0x49,0xa1,0x41,0x1d,0x13,0x4e,0x45,0x70,0x54),
  marker:guid(0x01,0xCD,0x87,0xF4,0x51,0xA9,0xCF,0x11,0x8E,0xE6,0x00,0xC0,0x0C,0x20,0x53,0x65),
  language:guid(0xa9,0x46,0x43,0x7c,0xe0,0xef,0xfc,0x4b,0xb2,0x29,0x39,0x3e,0xde,0x41,0x5c,0x85),
  encryption:guid(0xfb,0xb3,0x11,0x22,0x23,0xbd,0xd2,0x11,0xb4,0xb7,0x00,0xa0,0xc9,0x55,0xfc,0x6e),
  extEncryption:guid(0x14,0xe6,0x8a,0x29,0x22,0x26,0x17,0x4c,0xb9,0x35,0xda,0xe0,0x7e,0xe9,0x28,0x9c),
  simpleIndex:guid(0x90,0x08,0x00,0x33,0xB1,0xE5,0xCF,0x11,0x89,0xF4,0x00,0xA0,0xC9,0x03,0x49,0xCB),
  unknown:guid(0x12,0x34,0x56,0x78,0x9a,0xbc,0xde,0xf0,0x12,0x34,0x56,0x78,0x9a,0xbc,0xde,0xf0),
};
export class Bytes {
  private parts:number[]=[];
  u8(v:number){this.parts.push(v&255);return this;}
  u16(v:number){return this.u8(v).u8(v>>8);}
  u32(v:number){return this.u16(v&0xffff).u16(v>>>16);}
  u64(v:bigint|number){const b=BigInt(v);return this.u32(Number(b&0xffffffffn)).u32(Number(b>>32n&0xffffffffn));}
  raw(bytes:ArrayLike<number>){for(let i=0;i<bytes.length;i++)this.parts.push(bytes[i]!&255);return this;}
  utf16(text:string,nul=true){for(const unit of text)for(let i=0;i<unit.length;i++)this.u16(unit.charCodeAt(i));if(nul)this.u16(0);return this;}
  get length(){return this.parts.length;}
  build(){return Uint8Array.from(this.parts);}
}
export const utf16Bytes=(text:string,nul=true)=>new Bytes().utf16(text,nul).build();
export function object(id:Uint8Array,body:Uint8Array,sizeOverride?:bigint):Uint8Array{return new Bytes().raw(id).u64(sizeOverride??BigInt(body.length+24)).raw(body).build();}
export interface WaveFormat {readonly tag:number;readonly channels:number;readonly rate:number;readonly avgBytes:number;readonly blockAlign:number;readonly bits:number;readonly extra?:Uint8Array;readonly mask?:number;readonly subformat?:number;readonly size14?:boolean}
export function waveFormat(w:WaveFormat):Uint8Array{
  const b=new Bytes().u16(w.tag).u16(w.channels).u32(w.rate).u32(w.avgBytes).u16(w.blockAlign);
  if(w.size14)return b.build();
  b.u16(w.bits);
  if(w.tag===0xfffe){b.u16(22+(w.extra?.length??0)).u16(w.bits).u32(w.mask??0).u32(w.subformat??1).raw([0x00,0x00,0x10,0x00,0x80,0x00,0x00,0xAA,0x00,0x38,0x9B,0x71]);}
  else b.u16(w.extra?.length??0);
  if(w.extra)b.raw(w.extra);
  return b.build();
}
export interface AudioStream {readonly kind:'audio';readonly number:number;readonly format:WaveFormat;readonly spread?:{readonly span:number;readonly packet:number;readonly chunk:number}|null}
export interface VideoStream {readonly kind:'video';readonly number:number;readonly width:number;readonly height:number;readonly fourcc:string;readonly bits?:number;readonly extra?:Uint8Array}
export type StreamSpec=AudioStream|VideoStream;
export function streamProperties(s:StreamSpec,timeOffset=0n):Uint8Array{
  let typeSpecific:Uint8Array,ec:Uint8Array,type:Uint8Array,conceal:Uint8Array;
  if(s.kind==='audio'){
    typeSpecific=waveFormat(s.format);type=G.audio;
    const spread=s.spread===undefined?{span:1,packet:s.format.blockAlign,chunk:s.format.blockAlign}:s.spread;
    conceal=spread?G.spread:G.noConceal;
    ec=spread?new Bytes().u8(spread.span).u16(spread.packet).u16(spread.chunk).u16(1).u8(0).build():new Uint8Array(0);
  }else{
    const extra=s.extra??new Uint8Array(0),bmi=new Bytes().u32(40+extra.length).u32(s.width).u32(s.height).u16(1).u16(s.bits??24).raw([...s.fourcc].map(c=>c.charCodeAt(0))).u32(s.width*s.height*3).u32(0).u32(0).u32(0).u32(0).raw(extra).build();
    typeSpecific=new Bytes().u32(s.width).u32(s.height).u8(2).u16(bmi.length).raw(bmi).build();type=G.video;conceal=G.noConceal;ec=new Uint8Array(0);
  }
  return object(G.stream,new Bytes().raw(type).raw(conceal).u64(timeOffset).u32(typeSpecific.length).u32(ec.length).u16(s.number).u32(0).raw(typeSpecific).raw(ec).build());
}
export interface FileProperties {readonly fileSize?:bigint;readonly creation?:bigint;readonly packets?:number;readonly playDuration:bigint;readonly sendDuration?:bigint;readonly preroll:number;readonly flags?:number;readonly minPacket:number;readonly maxPacket:number;readonly maxBitrate?:number}
export function fileProperties(p:FileProperties,fileSize:bigint):Uint8Array{
  return object(G.file,new Bytes().raw(new Uint8Array(16).fill(7)).u64(p.fileSize??fileSize).u64(p.creation??116444736000000000n).u64(p.packets??0).u64(p.playDuration).u64(p.sendDuration??p.playDuration).u32(p.preroll).u32(0).u32(p.flags??2).u32(p.minPacket).u32(p.maxPacket).u32(p.maxBitrate??0).build());
}
export interface ExtStream {readonly number:number;readonly leakRate?:number;readonly languageIndex?:number;readonly names?:readonly string[];readonly payloadExtensions?:readonly {readonly type:number;readonly size:number;readonly info?:number}[];readonly embedded?:Uint8Array}
export function extStreamProperties(e:ExtStream):Uint8Array{
  const b=new Bytes().u64(0).u64(0).u32(e.leakRate??0).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0).u16(e.number).u16(e.languageIndex??0).u64(0).u16(e.names?.length??0).u16(e.payloadExtensions?.length??0);
  for(const name of e.names??[]){const text=utf16Bytes(name);b.u16(0).u16(text.length).raw(text);}
  for(const p of e.payloadExtensions??[]){const id=new Uint8Array(16).fill(0x11);id[0]=p.type;b.raw(id).u16(p.size).u32(p.info??0).raw(new Uint8Array(p.info??0));}
  if(e.embedded)b.raw(e.embedded);
  return object(G.extStream,b.build());
}
export function headerExtension(children:readonly Uint8Array[]):Uint8Array{
  const inner=new Bytes();for(const c of children)inner.raw(c);const data=inner.build();
  return object(G.head1,new Bytes().raw(G.head2).u16(6).u32(data.length).raw(data).build());
}
export function contentDescription(fields:{readonly title?:string;readonly author?:string;readonly copyright?:string;readonly comment?:string;readonly rating?:string}):Uint8Array{
  const values=[fields.title,fields.author,fields.copyright,fields.comment,fields.rating].map(v=>v===undefined?new Uint8Array(0):utf16Bytes(v));
  const b=new Bytes();for(const v of values)b.u16(v.length);for(const v of values)b.raw(v);
  return object(G.comment,b.build());
}
export type TagValue={readonly type:0;readonly text:string}|{readonly type:1;readonly bytes:Uint8Array}|{readonly type:2|3|5;readonly value:number}|{readonly type:4;readonly value:bigint}|{readonly type:6;readonly bytes:Uint8Array};
function tagBytes(value:TagValue,bool32:boolean):Uint8Array{
  switch(value.type){
  case 0:return utf16Bytes(value.text);
  case 1:case 6:return value.bytes;
  case 2:return bool32?new Bytes().u32(value.value).build():new Bytes().u16(value.value).build();
  case 3:return new Bytes().u32(value.value).build();
  case 5:return new Bytes().u16(value.value).build();
  case 4:return new Bytes().u64(value.value).build();
  }
}
export function extendedContent(entries:readonly (readonly [string,TagValue])[]):Uint8Array{
  const b=new Bytes().u16(entries.length);
  for(const [name,value] of entries){const n=utf16Bytes(name),v=tagBytes(value,true);b.u16(n.length).raw(n).u16(value.type).u16(v.length).raw(v);}
  return object(G.extContent,b.build());
}
export function metadataObject(entries:readonly (readonly [number,string,TagValue])[],library=false):Uint8Array{
  const b=new Bytes().u16(entries.length);
  for(const [stream,name,value] of entries){const n=utf16Bytes(name),v=tagBytes(value,false);b.u16(0).u16(stream).u16(n.length).u16(value.type).u32(v.length).raw(n).raw(v);}
  return object(library?G.metadataLibrary:G.metadata,b.build());
}
export function languageList(languages:readonly string[]):Uint8Array{
  const b=new Bytes().u16(languages.length);for(const l of languages){const t=utf16Bytes(l);b.u8(t.length).raw(t);}
  return object(G.language,b.build());
}
/** One payload: a fragment of a media object with 8-byte (or custom) replicated data. */
export interface Payload {readonly stream:number;readonly key?:boolean;readonly seq?:number;readonly offset:number;readonly objectSize:number;readonly time:number;readonly data:Uint8Array;readonly replicated?:Uint8Array}
/** A compressed payload group (replicated data length 1): sub-payloads at time, time+delta, ... */
export interface Compressed {readonly stream:number;readonly key?:boolean;readonly seq?:number;readonly time:number;readonly delta:number;readonly objects:readonly Uint8Array[]}
export interface DataPacket {
  readonly payloads:readonly (Payload|Compressed)[];
  readonly sendTime:number;readonly duration?:number;
  /** 2-bit length types: packet length, sequence, padding; property: replicated, offset, media object number; segment length. */
  readonly lengthType?:number;readonly sequenceType?:number;readonly paddingType?:number;
  readonly replicatedType?:number;readonly offsetType?:number;readonly numberType?:number;readonly segmentType?:number;
  readonly multiple?:boolean;
  /** 'std': 0x82 00 00; 'none': no ECC byte. */
  readonly ecc?:'std'|'none';
}
function put(b:Bytes,type:number,value:number){if(type===1)b.u8(value);else if(type===2)b.u16(value);else if(type===3)b.u32(value);else if(value)throw new Error('value needs a length type');}
export function dataPacket(p:DataPacket,packetSize:number):Uint8Array{
  const lengthType=p.lengthType??0,sequenceType=p.sequenceType??0,paddingType=p.paddingType??2,replicatedType=p.replicatedType??1,offsetType=p.offsetType??3,numberType=p.numberType??1,segmentType=p.segmentType??2;
  const multiple=p.multiple??p.payloads.length>1;
  const body=new Bytes();
  if(multiple)body.u8(segmentType<<6|p.payloads.length);
  p.payloads.forEach((payload,index)=>{
    const last=index===p.payloads.length-1;
    // A zero-width media object number field is simply absent (demuxers ignore the sequence).
    body.u8((payload.key??true?0x80:0)|payload.stream);if(numberType)put(body,numberType,payload.seq??0);
    if('objects' in payload){
      put(body,offsetType,payload.time);put(body,replicatedType,1);body.u8(payload.delta);
      const group=new Bytes();for(const o of payload.objects)group.u8(o.length).raw(o);const g=group.build();
      if(multiple)put(body,segmentType,g.length);else if(!last)throw new Error('single payload');
      body.raw(g);
    }else{
      const replicated=payload.replicated??new Bytes().u32(payload.objectSize).u32(payload.time).build();
      put(body,offsetType,payload.offset);put(body,replicatedType,replicated.length);body.raw(replicated);
      if(multiple)put(body,segmentType,payload.data.length);
      body.raw(payload.data);
    }
  });
  const payloadBytes=body.build();
  const head=new Bytes();
  if((p.ecc??'std')==='std')head.u8(0x82).u8(0).u8(0);
  const flags=(multiple?1:0)|sequenceType<<1|paddingType<<3|lengthType<<5;
  head.u8(flags).u8(replicatedType|offsetType<<2|numberType<<4);
  const fixed=head.length+(lengthType===1?1:lengthType===2?2:lengthType===3?4:0)+(sequenceType===1?1:sequenceType===2?2:sequenceType===3?4:0)+(paddingType===1?1:paddingType===2?2:paddingType===3?4:0)+6;
  const padding=packetSize-fixed-payloadBytes.length;
  if(padding<0)throw new Error(`packet overflow by ${-padding}`);
  // Without a padding length, the declared packet length stops before the padding and min_pktsize supplies it.
  if(!paddingType&&padding&&!lengthType)throw new Error('padding needs a padding length or a packet length');
  if(lengthType)put(head,lengthType,paddingType?packetSize:packetSize-padding);put(head,sequenceType,0);
  if(paddingType)put(head,paddingType,padding);
  head.u32(p.sendTime).u16(p.duration??0);
  return new Bytes().raw(head.build()).raw(payloadBytes).raw(new Uint8Array(padding)).build();
}
export interface AsfFile {
  readonly file:FileProperties;
  readonly streams:readonly StreamSpec[];
  /** Additional header objects placed after the stream properties objects. */
  readonly objects?:readonly Uint8Array[];
  /** Objects placed before the file properties object. */
  readonly leading?:readonly Uint8Array[];
  readonly packets:readonly DataPacket[];
  readonly packetSize:number;
  /** Bytes after the data object (for example a simple index object). */
  readonly trailer?:Uint8Array;
  readonly dataSizeOverride?:bigint;
}
export function buildAsf(f:AsfFile):Uint8Array{
  const packets=f.packets.map(p=>dataPacket(p,f.packetSize)),dataBody=new Bytes().raw(new Uint8Array(16).fill(7)).u64(packets.length).u8(1).u8(1);
  for(const p of packets)dataBody.raw(p);
  const data=object(G.data,dataBody.build(),f.dataSizeOverride);
  const assemble=(fileSize:bigint)=>{
    const children=[...(f.leading??[]),fileProperties(f.file,fileSize),...f.streams.map(s=>streamProperties(s)),...(f.objects??[])];
    const inner=new Bytes();for(const c of children)inner.raw(c);const body=inner.build();
    return new Bytes().raw(G.header).u64(30+body.length).u32(children.length).u8(1).u8(2).raw(body).build();
  };
  let header=assemble(0n);
  const total=BigInt(header.length+data.length+(f.trailer?.length??0));
  header=assemble(total);
  return new Bytes().raw(header).raw(data).raw(f.trailer??new Uint8Array(0)).build();
}
/** Cut media objects into payloads that fill packets of a given size, one or several payloads per packet. */
export function packObjects(objects:readonly {readonly stream:number;readonly time:number;readonly data:Uint8Array;readonly key?:boolean}[],packetSize:number,maxPayloadsPerPacket:number,options:Partial<DataPacket>={}):DataPacket[]{
  const packets:DataPacket[]=[];let current:Payload[]=[],room=0;
  const width=(type:number|undefined,fallback:number)=>[0,1,2,4][type??fallback]!;
  const overhead=((options.ecc??'std')==='std'?3:0)+2+width(options.lengthType,0)+width(options.sequenceType,0)+width(options.paddingType,2)+6+1;
  const payloadOverhead=1+width(options.numberType,1)+width(options.offsetType,3)+width(options.replicatedType,1)+8+width(options.segmentType,2);
  const seq=new Map<number,number>();
  const close=()=>{if(current.length)packets.push({...options,payloads:current,sendTime:current[0]!.time,multiple:true});current=[];room=packetSize-overhead;};
  close();
  for(const o of objects){
    const number=(seq.get(o.stream)??0);seq.set(o.stream,number+1);
    let offset=0;
    while(offset<o.data.length){
      if(room<payloadOverhead+1||current.length>=maxPayloadsPerPacket)close();
      const take=Math.min(o.data.length-offset,room-payloadOverhead);
      current.push({stream:o.stream,key:o.key??true,seq:number&255,offset,objectSize:o.data.length,time:o.time,data:o.data.subarray(offset,offset+take)});
      room-=payloadOverhead+take;offset+=take;
    }
  }
  close();
  return packets;
}
