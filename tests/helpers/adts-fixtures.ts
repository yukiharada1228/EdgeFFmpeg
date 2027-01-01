// Fixture helpers for the ADTS muxer tests: AudioSpecificConfig bit strings and an esds DecSpecificInfo rewrite of a
// single-track, moov-last MP4 (the layout the pinned Native mov muxer writes without faststart), so no chunk offset moves.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

/** MSB-first bit fields, zero-padded to whole bytes, as hex. */
export function bitFields(fields:readonly (readonly [number,number])[]):string{
 let bits='';for(const [width,value] of fields)bits+=value.toString(2).padStart(width,'0').slice(-width);
 while(bits.length%8)bits+='0';
 let hex='';for(let at=0;at<bits.length;at+=8)hex+=parseInt(bits.slice(at,at+8),2).toString(16).padStart(2,'0');
 return hex;
}
/** GASpecificConfig-style AudioSpecificConfig: object type (escaped above 30), sampling index (+24-bit rate for 15), channel configuration, then `tail`. */
export function ascHex(objectType:number,samplingIndex:number,channels:number,tail:readonly (readonly [number,number])[]=[[1,0],[1,0],[1,0]]):string{
 return bitFields([...(objectType>=31?[[5,31],[6,objectType-32]] as const:[[5,objectType]] as const),[4,samplingIndex],...(samplingIndex===15?[[24,48000]] as const:[]),[4,channels],...tail]);
}
const boxBodies:Readonly<Record<string,number>>={moov:8,trak:8,mdia:8,minf:8,stbl:8,stsd:16,mp4a:36};
/**
 * Replaces the DecSpecificInfo payload (and optionally the objectTypeIndication) of the first esds box. The ES, DecoderConfig
 * and DecSpecificInfo descriptors must use the 4-byte length form the Native muxer writes; ancestor box sizes grow or
 * shrink with the payload. Throws for a moov before mdat when the size changes.
 */
export function rewriteDecoderSpecificInfo(input:Uint8Array,asc:string,objectTypeIndication?:number):Uint8Array{
 const source=Buffer.from(input),esds=source.indexOf(Buffer.from('esds'))-4;
 if(esds<0)throw new Error('No esds box');
 let at=esds+12;
 if(source[at]!==3||source[at+1]!==0x80)throw new Error('Unexpected ES descriptor layout');
 const esLength=at+4;at+=8;
 if(source[at]!==4||source[at+1]!==0x80)throw new Error('Unexpected DecoderConfig layout');
 const configLength=at+4,otiAt=at+5;at+=18;
 if(source[at]!==5||source[at+1]!==0x80)throw new Error('Unexpected DecSpecificInfo layout');
 const specificLength=at+4,start=at+5,end=start+source[specificLength]!,bytes=Buffer.from(asc,'hex'),delta=bytes.length-(end-start);
 if(delta&&source.indexOf(Buffer.from('moov'))<source.indexOf(Buffer.from('mdat')))throw new Error('moov precedes mdat');
 const output=Buffer.concat([source.subarray(0,start),bytes,source.subarray(end)]);
 output[specificLength]=bytes.length;output[configLength]=source[configLength]!+delta;output[esLength]=source[esLength]!+delta;
 if(objectTypeIndication!==undefined)output[otiAt]=objectTypeIndication;
 const fix=(from:number,to:number)=>{
  for(let box=from;box<to;){
   const size=source.readUInt32BE(box),type=source.toString('latin1',box+4,box+8);
   if(size<8)throw new Error('Unexpected box size');
   if(box<=esds&&esds<box+size){output.writeUInt32BE(size+delta,box);const body=boxBodies[type];if(body!==undefined)fix(box+body,box+size);}
   box+=size;
  }
 };
 fix(0,source.length);
 return new Uint8Array(output);
}
/**
 * Grows one sample of a single-track, moov-last MP4 by `extra` bytes of `fill` (appended to its payload): the mdat size,
 * the stsz entry and every stco chunk offset after the sample move accordingly.
 */
export function enlargeSample(input:Uint8Array,sampleIndex:number,extra:number,fill=0):Uint8Array{
 const source=Buffer.from(input),find=(type:string)=>{const at=source.indexOf(Buffer.from(type))-4;if(at<0)throw new Error('No '+type);return at;};
 const mdat=find('mdat'),stsz=find('stsz'),stco=find('stco');
 if(find('moov')<mdat)throw new Error('moov precedes mdat');
 if(source.readUInt32BE(stsz+12))throw new Error('Constant stsz');
 const count=source.readUInt32BE(stsz+16);if(sampleIndex>=count)throw new Error('No such sample');
 // Sample offsets from stsc/stco: walk chunks in order.
 const stsc=find('stsc'),runs=source.readUInt32BE(stsc+12),chunks=source.readUInt32BE(stco+12),sizes=Array.from({length:count},(_,i)=>source.readUInt32BE(stsz+20+i*4));
 let sample=0,position=-1;
 for(let chunk=0;chunk<chunks&&position<0;chunk++){
  let run=0;while(run+1<runs&&source.readUInt32BE(stsc+16+(run+1)*12)<=chunk+1)run++;
  let offset=source.readUInt32BE(stco+16+chunk*4);
  for(let i=0;i<source.readUInt32BE(stsc+20+run*12);i++,sample++){if(sample===sampleIndex){position=offset+sizes[sample]!;break;}offset+=sizes[sample]!;}
 }
 if(position<0)throw new Error('Sample not located');
 const output=Buffer.concat([source.subarray(0,position),Buffer.alloc(extra,fill),source.subarray(position)]);
 const moved=(at:number)=>at>=position?at+extra:at;
 output.writeUInt32BE(source.readUInt32BE(mdat)+extra,mdat);
 output.writeUInt32BE(sizes[sampleIndex]!+extra,moved(stsz)+20+sampleIndex*4);
 for(let chunk=0;chunk<chunks;chunk++){const at=moved(stco)+16+chunk*4,value=output.readUInt32BE(at);if(value>=position)output.writeUInt32BE(value+extra,at);}
 return new Uint8Array(output);
}
/** The first esds DecSpecificInfo payload as hex. */
export function decoderSpecificInfo(input:Uint8Array):string{
 const source=Buffer.from(input),esds=source.indexOf(Buffer.from('esds'))-4,at=esds+12+8+18;
 if(source[at]!==5)throw new Error('No DecSpecificInfo');
 return source.subarray(at+5,at+5+source[at+4]!).toString('hex');
}
export interface FrozenMp4Input {readonly corpus:string;readonly id:string;readonly data:Uint8Array}
/** Every frozen MP4 input of the compat/behavior-specs/mp4-* corpora, with each recorded sha256 checked. */
export function loadFrozenMp4Inputs():FrozenMp4Input[]{
 const files:[string,string][]=[
  ['mp4-aac-entries','inputs.json'],['mp4-aac-explicit','inputs.json'],['mp4-aac-zero','inputs.json'],['mp4-audio-boundaries','inputs.json'],
  ['mp4-audio-clocks','inputs.json'],['mp4-audio-edits','inputs.json'],['mp4-audio-intervals','inputs.json'],['mp4-demux','inputs.json'],
  ['mp4-edit-rates','inputs.json'],['mp4-leading-edits','inputs.json'],['mp4-multiple-edits','inputs.json'],['mp4-negative-edits','inputs.json'],
  ['mp4-selected-errors','inputs.json'],['mp4-zero-copy','inputs.json'],['mp4-mux','wide-inputs.json'],['mp4-mux','disposition-inputs.json'],
  ['mp4-selection','id-inputs.json'],['mp4-selection','language-inputs.json'],
 ];
 const rows:FrozenMp4Input[]=[];
 for(const [corpus,file] of files){
  const parsed=JSON.parse(readFileSync(`compat/behavior-specs/${corpus}/${file}`,'utf8')) as {id:string;input:string;sha256?:string}[];
  for(const row of parsed){
   const data=new Uint8Array(Buffer.from(row.input,'base64'));
   if(row.sha256!==undefined&&createHash('sha256').update(data).digest('hex')!==row.sha256)throw new Error(`Changed frozen input ${corpus}/${row.id}`);
   rows.push({corpus:`${corpus}/${file}`,id:row.id,data});
  }
 }
 return rows;
}
