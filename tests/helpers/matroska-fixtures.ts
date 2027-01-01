// Independent EBML writer for hand-built Matroska test inputs: element IDs are written with their marker bits, sizes as
// minimal (or forced-width/unknown) EBML numbers, integers big-endian without leading zero bytes.
export type Ebml=Uint8Array;
const concat=(parts:readonly Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
export function idBytes(id:number):Uint8Array{const bytes:number[]=[];let value=id;while(value>0){bytes.unshift(value&255);value=Math.floor(value/256);}return Uint8Array.from(bytes);}
/** EBML size: minimal width unless forced; width 8 all-ones when unknown. */
export function sizeBytes(size:number|null,width?:number):Uint8Array{
  if(size===null){const w=width??8,out=new Uint8Array(w).fill(255);out[0]=(1<<(8-w))-1|(0x80>>(w-1));return out;}
  let w=width??1;while(size>=2**(7*w)-1)w++;
  const out=new Uint8Array(w);let value=BigInt(size)|(1n<<BigInt(7*w));for(let i=w-1;i>=0;i--){out[i]=Number(value&255n);value>>=8n;}
  return out;
}
export const el=(id:number,...children:readonly Uint8Array[]):Ebml=>{const body=concat(children);return concat([idBytes(id),sizeBytes(body.length),body]);};
export const elUnknown=(id:number,...children:readonly Uint8Array[]):Ebml=>concat([idBytes(id),sizeBytes(null),...children]);
export const uint=(id:number,value:number|bigint):Ebml=>{let v=BigInt(value);const bytes:number[]=[];do{bytes.unshift(Number(v&255n));v>>=8n;}while(v>0n);return el(id,Uint8Array.from(bytes));};
export const sint=(id:number,value:number):Ebml=>{const bytes:number[]=[];let v=BigInt(value);for(let i=0;i<8;i++){bytes.unshift(Number(BigInt.asUintN(8,v)));v>>=8n;if((v===0n&&!(bytes[0]!&0x80))||(v===-1n&&(bytes[0]!&0x80)))break;}return el(id,Uint8Array.from(bytes));};
export const str=(id:number,value:string):Ebml=>el(id,new TextEncoder().encode(value));
export const bin=(id:number,value:Uint8Array):Ebml=>el(id,value);
export const f64=(id:number,value:number):Ebml=>{const out=new Uint8Array(8);new DataView(out.buffer).setFloat64(0,value);return el(id,out);};
export const f32=(id:number,value:number):Ebml=>{const out=new Uint8Array(4);new DataView(out.buffer).setFloat32(0,value);return el(id,out);};
export const bytes=concat;
export const I={EBML:0x1A45DFA3,DocType:0x4282,DocTypeVersion:0x4287,DocTypeReadVersion:0x4285,Segment:0x18538067,SeekHead:0x114D9B74,Seek:0x4DBB,SeekID:0x53AB,SeekPosition:0x53AC,
  Info:0x1549A966,TimecodeScale:0x2AD7B1,Duration:0x4489,Title:0x7BA9,MuxingApp:0x4D80,WritingApp:0x5741,Tracks:0x1654AE6B,TrackEntry:0xAE,TrackNumber:0xD7,TrackUID:0x73C5,TrackType:0x83,
  FlagDefault:0x88,FlagLacing:0x9C,Language:0x22B59C,Name:0x536E,CodecID:0x86,CodecPrivate:0x63A2,DefaultDuration:0x23E383,Video:0xE0,PixelWidth:0xB0,PixelHeight:0xBA,DisplayWidth:0x54B0,
  DisplayHeight:0x54BA,DisplayUnit:0x54B2,ColourSpace:0x2EB524,Audio:0xE1,SamplingFrequency:0xB5,Channels:0x9F,BitDepth:0x6264,ContentEncodings:0x6D80,ContentEncoding:0x6240,
  ContentEncodingScope:0x5032,ContentEncodingType:0x5033,ContentCompression:0x5034,ContentCompAlgo:0x4254,ContentCompSettings:0x4255,ContentEncryption:0x5035,
  Cluster:0x1F43B675,Timecode:0xE7,SimpleBlock:0xA3,BlockGroup:0xA0,Block:0xA1,BlockDuration:0x9B,ReferenceBlock:0xFB,Void:0xEC,CRC32:0xBF,Cues:0x1C53BB6B,CuePoint:0xBB,CueTime:0xB3,
  CueTrackPositions:0xB7,CueTrack:0xF7,CueClusterPosition:0xF1,Tags:0x1254C367,Tag:0x7373,Targets:0x63C0,TargetTypeValue:0x68CA,TargetType:0x63CA,TagTrackUID:0x63C5,SimpleTag:0x67C8,
  TagName:0x45A3,TagString:0x4487,TagLanguage:0x447A,TagDefault:0x4484,Chapters:0x1043A770,EditionEntry:0x45B9,ChapterAtom:0xB6,ChapterUID:0x73C4,ChapterTimeStart:0x91,ChapterDisplay:0x80,ChapString:0x85};
export const header=(docType='matroska')=>el(I.EBML,uint(0x4286,1),uint(0x42F7,1),uint(0x42F2,4),uint(0x42F3,8),str(I.DocType,docType),uint(I.DocTypeVersion,4),uint(I.DocTypeReadVersion,2));
/** Block payload: track number, int16 timecode, flags, then lacing header and frames. */
export function block(track:number,timecode:number,flags:number,frames:readonly Uint8Array[],lacing:'none'|'xiph'|'fixed'|'ebml'='none'):Uint8Array{
  const head=[0x80|track,(timecode>>8)&255,timecode&255];
  const laceBits=lacing==='xiph'?2:lacing==='fixed'?4:lacing==='ebml'?6:0;
  const first=Uint8Array.from([head[0]!,head[1]!,head[2]!,flags|laceBits]);
  if(lacing==='none')return concat([first,...frames]);
  const lace:number[]=[frames.length-1];
  if(lacing==='xiph')for(const frame of frames.slice(0,-1)){let n=frame.length;while(n>=255){lace.push(255);n-=255;}lace.push(n);}
  if(lacing==='ebml'){
    const num=(value:number)=>Array.from(sizeBytes(value));
    lace.push(...num(frames[0]!.length));
    for(let i=1;i<frames.length-1;i++){
      const delta=frames[i]!.length-frames[i-1]!.length;let w=1;while(!(delta>-(2**(7*w-1))+1&&delta<2**(7*w-1)-1))w++;
      const raw=BigInt(delta)+(1n<<BigInt(7*w-1))-1n,b:number[]=[];let v=raw|(1n<<BigInt(7*w));for(let k=0;k<w;k++){b.unshift(Number(v&255n));v>>=8n;}lace.push(...b);
    }
  }
  return concat([first,Uint8Array.from(lace),...frames]);
}
export const simpleBlock=(track:number,timecode:number,key:boolean,frames:readonly Uint8Array[],lacing:'none'|'xiph'|'fixed'|'ebml'='none')=>bin(I.SimpleBlock,block(track,timecode,key?0x80:0,frames,lacing));
export function pattern(length:number,seed:number):Uint8Array{const out=new Uint8Array(length);let x=seed>>>0||1;for(let i=0;i<length;i++){x^=x<<13;x^=x>>>17;x^=x<<5;out[i]=x&255;}return out;}
/** A segment with Info and Tracks, then the given level-1 elements; known sizes unless unknownSegment. */
export function file(options:{readonly docType?:string;readonly timecodeScale?:number;readonly duration?:number;readonly title?:string;readonly muxingApp?:string;readonly tracks:readonly Uint8Array[];readonly before?:readonly Uint8Array[];readonly body:readonly Uint8Array[];readonly unknownSegment?:boolean}):Uint8Array{
  const info=el(I.Info,uint(I.TimecodeScale,options.timecodeScale??1000000),str(I.MuxingApp,options.muxingApp??'Lavf'),str(I.WritingApp,'test'),...(options.duration!==undefined?[f64(I.Duration,options.duration)]:[]),...(options.title!==undefined?[str(I.Title,options.title)]:[]));
  const children=[...(options.before??[]),info,el(I.Tracks,...options.tracks),...options.body];
  return concat([header(options.docType),options.unknownSegment?elUnknown(I.Segment,...children):el(I.Segment,...children)]);
}
export function pcmTrack(options:{readonly number:number;readonly uid?:number;readonly codecId?:string;readonly rate?:number;readonly channels?:number;readonly bitDepth?:number;readonly defaultDuration?:number;readonly language?:string|null;readonly name?:string;readonly flagDefault?:number;readonly extra?:readonly Uint8Array[]}):Uint8Array{
  return el(I.TrackEntry,uint(I.TrackNumber,options.number),uint(I.TrackUID,options.uid??options.number),uint(I.TrackType,2),str(I.CodecID,options.codecId??'A_PCM/INT/LIT'),
    ...(options.language===null?[]:[str(I.Language,options.language??'und')]),...(options.name?[str(I.Name,options.name)]:[]),...(options.flagDefault!==undefined?[uint(I.FlagDefault,options.flagDefault)]:[]),
    ...(options.defaultDuration?[uint(I.DefaultDuration,options.defaultDuration)]:[]),...(options.extra??[]),
    el(I.Audio,f64(I.SamplingFrequency,options.rate??44100),uint(I.Channels,options.channels??2),uint(I.BitDepth,options.bitDepth??16)));
}
export function videoTrack(options:{readonly number:number;readonly codecId?:string;readonly width:number;readonly height:number;readonly colourSpace?:string;readonly defaultDuration?:number;readonly codecPrivate?:Uint8Array;readonly display?:readonly [number,number,number];readonly extra?:readonly Uint8Array[]}):Uint8Array{
  return el(I.TrackEntry,uint(I.TrackNumber,options.number),uint(I.TrackUID,options.number),uint(I.TrackType,1),str(I.CodecID,options.codecId??'V_UNCOMPRESSED'),str(I.Language,'und'),
    ...(options.defaultDuration?[uint(I.DefaultDuration,options.defaultDuration)]:[]),...(options.codecPrivate?[bin(I.CodecPrivate,options.codecPrivate)]:[]),...(options.extra??[]),
    el(I.Video,uint(I.PixelWidth,options.width),uint(I.PixelHeight,options.height),...(options.display?[uint(I.DisplayWidth,options.display[0]),uint(I.DisplayHeight,options.display[1]),uint(I.DisplayUnit,options.display[2])]:[]),
      ...(options.colourSpace?[bin(I.ColourSpace,new TextEncoder().encode(options.colourSpace))]:[])));
}
