// Synthetic ASF inputs shared by the unit and differential ASF suites.
import {buildAsf,packObjects,contentDescription,extendedContent,metadataObject,languageList,extStreamProperties,headerExtension,object,G,Bytes,streamProperties} from './asf-writer.js';
import type {AsfFile,DataPacket,StreamSpec,Payload} from './asf-writer.js';
export const pcmStereo:StreamSpec={kind:'audio',number:1,format:{tag:1,channels:2,rate:8000,avgBytes:32000,blockAlign:4,bits:16}};
export const pcmMono:StreamSpec={kind:'audio',number:2,format:{tag:1,channels:1,rate:11025,avgBytes:22050,blockAlign:2,bits:16}};
/** Deterministic object payloads. */
export function bytes(length:number,seed:number):Uint8Array{return Uint8Array.from({length},(_,i)=>(i*131+seed*71+(i>>5))&255);}
/** Media objects of one stream at a constant millisecond step from a first presentation time (preroll included). */
export function objects(stream:number,count:number,size:number|((i:number)=>number),first:number,step:number|((i:number)=>number),key:(i:number)=>boolean=()=>true){
  return Array.from({length:count},(_,i)=>({stream,time:first+(typeof step==='number'?i*step:step(i)),data:bytes(typeof size==='number'?size:size(i),stream*1000+i),key:key(i)}));
}
export function interleave<T extends {time:number}>(...lists:T[][]):T[]{return lists.flat().map((o,i)=>({o,i})).sort((a,b)=>a.o.time-b.o.time||a.i-b.i).map(({o})=>o);}
const base=(packets:DataPacket[],extra:Partial<AsfFile>={}):AsfFile=>({file:{playDuration:30000000n,preroll:3100,minPacket:512,maxPacket:512},streams:[pcmStereo],packets,packetSize:512,...extra});
export interface AsfCase {readonly name:string;readonly file:Uint8Array}
/** Data-packet layouts: fragments, multiple payloads, every length-type width, compressed payloads, padding forms and ECC. */
export function packetCases():AsfCase[]{
  const cases:AsfCase[]=[];
  const add=(name:string,f:AsfFile)=>cases.push({name,file:buildAsf(f)});
  const audio=objects(1,40,400,3100,50);
  add('fragments-single',base(packObjects(audio,512,1,{lengthType:0,paddingType:2})));
  add('multi-payload',base(packObjects(objects(1,60,120,3100,15),512,8)));
  for(const [offsetType,replicatedType,numberType,segmentType,paddingType,lengthType] of [[1,1,0,1,1,0],[2,2,2,2,3,2],[3,3,3,3,2,3],[2,1,1,2,0,2],[3,1,2,1,0,3]] as const){
    const name=`widths-${offsetType}${replicatedType}${numberType}${segmentType}${paddingType}${lengthType}`;
    const list=objects(1,30,offsetType===1?60:200,3100,25);
    add(name,{...base(packObjects(list,offsetType===1?255:512,4,{offsetType,replicatedType,numberType,segmentType,paddingType,lengthType})),packetSize:offsetType===1?255:512,file:{playDuration:30000000n,preroll:3100,minPacket:offsetType===1?255:512,maxPacket:offsetType===1?255:512}});
  }
  // Compressed payload groups: sub-payload times advance by the delta from the offset field.
  const groups:DataPacket[]=[];
  for(let p=0;p<12;p++)groups.push({sendTime:3100+p*80,payloads:[{stream:1,seq:p,time:3100+p*80,delta:20,objects:[bytes(80,p),bytes(80,p+50),bytes(80,p+90),bytes(80,p+120)]}],multiple:true});
  add('compressed',base(groups));
  const mixed:DataPacket[]=[];
  for(let p=0;p<10;p++)mixed.push({sendTime:3100+p*60,payloads:[{stream:1,seq:2*p,time:3100+p*60,delta:10,objects:[bytes(40,p),bytes(40,p+7),bytes(40,p+9)]},{stream:1,seq:2*p+1,offset:0,objectSize:120,time:3100+p*60+30,data:bytes(120,p+300)}],multiple:true});
  add('compressed-mixed',base(mixed));
  add('single-compressed',base(Array.from({length:8},(_,p)=>({sendTime:3100+p*40,multiple:false,payloads:[{stream:1,seq:p,time:3100+p*40,delta:20,objects:[bytes(160,p),bytes(160,p+1)]}]}))));
  add('no-ecc',base(packObjects(audio,512,3,{ecc:'none'})));
  add('implicit-padding',base(packObjects(objects(1,20,100,3100,25),512,2,{paddingType:0,lengthType:2})));
  // Fragments lost or repeated: a continuation without a start is skipped, a restarted object frees the partial one.
  const lossy:Payload[][]=[
    [{stream:1,offset:100,objectSize:300,time:3100,data:bytes(100,1)}],
    [{stream:1,offset:0,objectSize:300,time:3150,data:bytes(150,2)}],
    [{stream:1,offset:0,objectSize:200,time:3200,data:bytes(200,3)}],
    [{stream:1,offset:0,objectSize:300,time:3250,data:bytes(100,4)},{stream:1,offset:200,objectSize:300,time:3250,data:bytes(100,5)}],
    [{stream:1,offset:100,objectSize:300,time:3250,data:bytes(100,6)}],
    [{stream:1,offset:0,objectSize:200,time:3300,data:bytes(200,7)}],
  ];
  add('lossy-fragments',base(lossy.map((payloads,i)=>({sendTime:3100+i*50,payloads,multiple:true}))));
  // Non-monotonic audio timestamps, raised to the previous DTS by the framecrc muxing path.
  add('non-monotonic',base(packObjects(objects(1,20,160,3100,i=>i===7?40:i===8?30:i*20),512,3)));
  add('late-start',base(packObjects(objects(1,20,160,3600,20),512,3)));
  add('early-times',base(packObjects(objects(1,20,160,3000,20),512,3)));
  add('zero-preroll',{...base(packObjects(objects(1,20,160,250,20),512,3)),file:{playDuration:30000000n,preroll:0,minPacket:512,maxPacket:512}});
  // Two streams: the PCM stream with the most channels wins the default audio selection.
  const two=interleave(objects(1,30,160,3100,20),objects(2,30,110,3105,20));
  add('two-audio',base(packObjects(two,512,4),{streams:[pcmStereo,pcmMono]}));
  add('index-trailer',base(packObjects(audio,512,4),{trailer:object(G.simpleIndex,new Bytes().raw(new Uint8Array(16)).u64(10000000n).u32(0).u32(0).build())}));
  // A header file size far from the real size: no stream duration, so durations come from the bit rate.
  add('size-mismatch',{...base(packObjects(audio,512,4)),file:{fileSize:999999n,playDuration:30000000n,preroll:3100,minPacket:512,maxPacket:512}});
  add('wide-pcm',base(packObjects(objects(1,30,288,3100,20),512,2),{streams:[{kind:'audio',number:1,format:{tag:1,channels:3,rate:48000,avgBytes:432000,blockAlign:9,bits:24}}]}));
  add('extensible',base(packObjects(objects(1,30,240,3100,20),512,2),{streams:[{kind:'audio',number:1,format:{tag:0xfffe,channels:6,rate:16000,avgBytes:192000,blockAlign:12,bits:16,mask:0x3f,subformat:1}}]}));
  add('float',base(packObjects(objects(1,30,256,3100,20),512,2),{streams:[{kind:'audio',number:1,format:{tag:3,channels:2,rate:8000,avgBytes:64000,blockAlign:8,bits:32}}]}));
  add('alaw-inconsistent-rate',base(packObjects(objects(1,30,200,3100,25),512,2),{streams:[{kind:'audio',number:1,format:{tag:6,channels:1,rate:8000,avgBytes:1234,blockAlign:1,bits:8}}]}));
  add('u8-size14',base(packObjects(objects(1,30,200,3100,25),512,2),{streams:[{kind:'audio',number:1,format:{tag:1,channels:1,rate:8000,avgBytes:8000,blockAlign:1,bits:8,size14:true}}]}));
  return cases;
}
/** Header objects: metadata forms, aspect ratios, languages, header extension and bit rates. */
export function headerCases():AsfCase[]{
  const packets=packObjects(objects(1,20,160,3100,20),512,3),cases:AsfCase[]=[];
  const add=(name:string,extra:Partial<AsfFile>)=>cases.push({name,file:buildAsf({...base(packets),...extra})});
  add('content-description',{objects:[contentDescription({title:'Title',author:'Author',copyright:'(c)',comment:'A comment',rating:'PG'})]});
  add('extended-content',{objects:[extendedContent([['WM/AlbumTitle',{type:0,text:'Album'}],['WM/TrackNumber',{type:3,value:7}],['IsVBR',{type:2,value:1}],['WM/Year',{type:0,text:'1999'}],['Big',{type:4,value:12345678901n}],['Small',{type:5,value:65535}],['Bytes',{type:1,bytes:Uint8Array.of(1,2,3,4)}],['Guid',{type:6,bytes:new Uint8Array(16)}],['Empty',{type:0,text:''}],['xmp:skip',{type:0,text:'x'}],['WM/EncodingSettings',{type:0,text:'enc'}],['WM/Tool',{type:0,text:'tool'}],['author',{type:0,text:'lower'}]])]});
  add('override',{objects:[contentDescription({title:'First'}),extendedContent([['Title',{type:0,text:'Second'}],['WM/Genre',{type:0,text:'Jazz'}]]),contentDescription({author:'Writer'})]});
  const video:StreamSpec={kind:'video',number:2,width:64,height:48,fourcc:'WMV2',extra:Uint8Array.of(0x4f,0x80,0x04,0x00)};
  const vid=packObjects(interleave(objects(1,30,160,3100,20),objects(2,15,300,3100,40,i=>i%5===0)),512,4);
  add('aspect-metadata',{streams:[pcmStereo,video],packets:vid,objects:[headerExtension([metadataObject([[2,'AspectRatioX',{type:3,value:16}],[2,'AspectRatioY',{type:3,value:9}],[0,'WM/Composer',{type:0,text:'Composer'}]])])]});
  add('aspect-global',{streams:[pcmStereo,video],packets:vid,objects:[extendedContent([['AspectRatioX',{type:3,value:4}],['AspectRatioY',{type:3,value:6}]])]});
  add('aspect-library',{streams:[pcmStereo,video],packets:vid,objects:[headerExtension([metadataObject([[2,'AspectRatioX',{type:5,value:10}],[2,'AspectRatioY',{type:5,value:11}],[1,'WM/Publisher',{type:0,text:'Pub'}],[0,'Flag',{type:2,value:1}]],true)])]});
  add('language',{objects:[headerExtension([languageList(['en-US','fr','zz','sh']),extStreamProperties({number:1,languageIndex:1,leakRate:64000}),extStreamProperties({number:9,languageIndex:0})])]});
  // The deprecated ISO 639-1 rows sit unsorted at the end of the table, so bsearch finds some of them and not others.
  for(const code of ['in','iw','ji','jw','mo','sh','zu','zh','yo','tw','ja','aa','cy','sq','EN','e'])add(`language-${code}`,{objects:[headerExtension([languageList([code]),extStreamProperties({number:1,languageIndex:0})])]});
  add('language-top-level',{objects:[languageList(['de-DE']),extStreamProperties({number:1,languageIndex:0,leakRate:1000,names:['Main']})]});
  add('ext-embedded-stream',{streams:[],objects:[headerExtension([extStreamProperties({number:1,leakRate:777,embedded:streamProperties(pcmStereo)})])]});
  const extended:DataPacket[]=[];
  for(let p=0;p<10;p++)extended.push({sendTime:3100+p*40,multiple:true,payloads:[0,1].map(k=>({stream:1,seq:2*p+k,offset:0,objectSize:160,time:3100+p*40+k*20,data:bytes(160,2*p+k),replicated:new Bytes().u32(160).u32(3100+p*40+k*20).u16(40).u16(3).raw([9,9,9]).u8(5).build()}))});
  add('payload-extensions',{objects:[headerExtension([extStreamProperties({number:1,payloadExtensions:[{type:0x50,size:2},{type:0x5b,size:0xffff},{type:0xb7,size:1,info:3}]})])],packets:extended});
  add('marker-and-unknown',{objects:[object(G.marker,new Bytes().raw(new Uint8Array(16)).u32(1).u16(0).u16(0).u64(0).u64(5000000).u16(20).u32(0).u32(0).u32(2).utf16('A').build()),object(G.unknown,Uint8Array.of(1,2,3,4))]});
  add('creation-time',{file:{playDuration:30000000n,preroll:3100,minPacket:512,maxPacket:512,creation:132000000000000000n}});
  add('objects-before-file-properties',{leading:[contentDescription({title:'Early'})]});
  return cases;
}
/** Inputs refused before any output is opened, with the reason in the message. */
export function refusalCases():(AsfCase&{readonly message:RegExp})[]{
  const packets=packObjects(objects(1,10,160,3100,20),512,3),cases:(AsfCase&{readonly message:RegExp})[]=[];
  const add=(name:string,message:RegExp,extra:Partial<AsfFile>)=>cases.push({name,message,file:buildAsf({...base(packets),...extra})});
  add('broadcast',/broadcast/,{file:{playDuration:30000000n,preroll:3100,minPacket:512,maxPacket:512,flags:1}});
  add('drm',/DRM protected stream detected/,{objects:[object(G.encryption,new Bytes().u32(0).u32(0).u32(0).u32(0).build())]});
  add('ext-drm',/Ext DRM protected stream detected/,{objects:[object(G.extEncryption,new Uint8Array(8))]});
  add('mp3',/audio codec tag 0x0055/,{streams:[{kind:'audio',number:1,format:{tag:0x55,channels:2,rate:44100,avgBytes:16000,blockAlign:1,bits:0}}]});
  add('mpeg4-video',/video codec tag/,{streams:[pcmStereo,{kind:'video',number:2,width:32,height:32,fourcc:'XVID'}]});
  add('palette',/palette/,{streams:[pcmStereo,{kind:'video',number:2,width:32,height:32,fourcc:'WMV2',bits:8,extra:new Uint8Array(1024)}]});
  add('descrambling',/descrambling/,{streams:[{...pcmStereo,spread:{span:2,packet:8,chunk:4}} as StreamSpec]});
  add('pts-extension',/payload extension systems of type 0x2a/,{objects:[headerExtension([extStreamProperties({number:1,payloadExtensions:[{type:0x2a,size:0xffff}]})])]});
  add('aspect-extension',/payload extension systems of type 0x54/,{objects:[headerExtension([extStreamProperties({number:1,payloadExtensions:[{type:0x54,size:2}]})])]});
  add('picture',/WM\/Picture/,{objects:[extendedContent([['WM/Picture',{type:1,bytes:new Uint8Array(12)}]])]});
  add('no-data-size',/without a usable size/,{dataSizeOverride:50n});
  add('truncated',/Truncated ASF data object/,{dataSizeOverride:100000n});
  add('wma-no-block-align',/native decoder cannot open/,{streams:[{kind:'audio',number:1,format:{tag:0x161,channels:1,rate:44100,avgBytes:8000,blockAlign:0,bits:16,extra:new Uint8Array(6)}}]});
  add('no-channels',/without channels/,{streams:[{kind:'audio',number:1,format:{tag:1,channels:0,rate:8000,avgBytes:0,blockAlign:0,bits:16}}]});
  add('command',/command \(data\) streams/,{objects:[object(G.stream,new Bytes().raw(G.command).raw(G.noConceal).u64(0).u32(0).u32(0).u16(3).u32(0).build())]});
  return cases;
}
/** Inputs native itself rejects while opening; the port reports the same exit status before any output. */
export function nativeErrorCases():AsfCase[]{
  const packets=packObjects(objects(1,10,160,3100,20),512,3),cases:AsfCase[]=[];
  const add=(name:string,extra:Partial<AsfFile>)=>cases.push({name,file:buildAsf({...base(packets),...extra})});
  add('wav-size-13',{streams:[],objects:[object(G.stream,new Bytes().raw(G.audio).raw(G.noConceal).u64(0).u32(13).u32(0).u16(1).u32(0).raw(new Uint8Array(13)).build())]});
  add('zero-sample-rate',{streams:[{kind:'audio',number:1,format:{tag:1,channels:2,rate:0,avgBytes:0,blockAlign:4,bits:16}}]});
  add('negative-sample-rate',{streams:[{kind:'audio',number:1,format:{tag:1,channels:2,rate:-5,avgBytes:0,blockAlign:4,bits:16}}]});
  add('huge-min-packet',{file:{playDuration:30000000n,preroll:3100,minPacket:2**29,maxPacket:512}});
  add('small-object',{objects:[object(G.unknown,new Uint8Array(0),16n)]});
  add('unknown-stream-type',{objects:[object(G.stream,new Bytes().raw(G.unknown).raw(G.noConceal).u64(0).u32(0).u32(0).u16(3).u32(0).build())]});
  const file=buildAsf(base(packets));file[0]=0x31;cases.push({name:'bad-guid',file});
  return cases;
}
