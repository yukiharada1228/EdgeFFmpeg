// Hand-built Matroska inputs covering layouts the pinned matroska muxer never writes (lacing, BlockGroups, header
// stripping, unknown sizes, Tags targets, SeekHead references, other timecode scales), plus inputs the port refuses.
import {I,bin,bytes,el,elUnknown,file,pattern,pcmTrack,sint,simpleBlock,str,uint,videoTrack,block} from './matroska-fixtures.js';

const pcm=(samples:number,seed:number,channels=2)=>pattern(samples*channels*2,seed);
const cluster=(timecode:number,...blocks:readonly Uint8Array[])=>el(I.Cluster,uint(I.Timecode,timecode),...blocks);
const blockGroup=(payload:Uint8Array,...extra:readonly Uint8Array[])=>el(I.BlockGroup,bin(I.Block,payload),...extra);
const simpleTag=(name:string,value:string,...extra:readonly Uint8Array[])=>el(I.SimpleTag,str(I.TagName,name),str(I.TagString,value),...extra);

/** Inputs Edge demuxes; their -c copy framecrc/framemd5 and decoded outputs are compared with Native. */
export function acceptedMatroskaCases():{readonly name:string;readonly data:Uint8Array}[]{
  const stereo=pcmTrack({number:1});
  const cases:{name:string;data:Uint8Array}[]=[];
  cases.push({name:'lace-xiph-nodur',data:file({tracks:[stereo],body:[
    cluster(0,simpleBlock(1,0,true,[pcm(1024,1),pcm(500,2),pcm(1024,3)],'xiph'),simpleBlock(1,60,true,[pcm(300,4)])),
    cluster(200,simpleBlock(1,0,true,[pcm(1024,5),pcm(1024,6)],'xiph'),simpleBlock(1,47,true,[pcm(2000,7)]))]})});
  cases.push({name:'lace-xiph-dur',data:file({tracks:[pcmTrack({number:1,defaultDuration:23219954})],body:[
    cluster(0,simpleBlock(1,0,true,[pcm(1024,8),pcm(1024,9),pcm(1024,10)],'xiph'),simpleBlock(1,70,true,[pcm(1024,11),pcm(1024,12)],'xiph'))]})});
  cases.push({name:'lace-ebml',data:file({tracks:[stereo],body:[
    cluster(0,simpleBlock(1,0,true,[pcm(100,13),pcm(900,14),pcm(50,15),pcm(1500,16),pcm(64,17)],'ebml'),simpleBlock(1,80,true,[pcm(256,18),pcm(256,19)],'ebml'))]})});
  cases.push({name:'lace-fixed',data:file({tracks:[pcmTrack({number:1,defaultDuration:10000000})],body:[
    cluster(0,simpleBlock(1,0,true,[pcm(441,20),pcm(441,21),pcm(441,22)],'fixed'),simpleBlock(1,30,true,[pcm(441,23),pcm(441,24),pcm(441,25),pcm(441,26)],'fixed'))]})});
  cases.push({name:'blockgroup',data:file({tracks:[stereo],body:[
    cluster(0,blockGroup(block(1,0,0,[pcm(1024,27)]),uint(I.BlockDuration,30)),blockGroup(block(1,30,0,[pcm(1024,28)]),sint(I.ReferenceBlock,-30)),
      blockGroup(block(1,53,0,[pcm(700,29),pcm(700,30)],'xiph'),uint(I.BlockDuration,40)),simpleBlock(1,93,false,[pcm(512,31)]))]})});
  const strip=Uint8Array.from([0x11,0x22,0x33,0x44]);
  const encoded=pcmTrack({number:1,extra:[el(I.ContentEncodings,el(I.ContentEncoding,uint(I.ContentEncodingScope,1),uint(I.ContentEncodingType,0),el(I.ContentCompression,uint(I.ContentCompAlgo,3),bin(I.ContentCompSettings,strip))))]});
  cases.push({name:'headerstrip',data:file({tracks:[encoded],body:[cluster(0,simpleBlock(1,0,true,[pcm(1023,32).subarray(0,4092)]),simpleBlock(1,23,true,[pcm(1023,33).subarray(0,4092)]),simpleBlock(1,46,true,[pcm(100,34).subarray(0,396),pcm(100,35).subarray(0,396)],'xiph'))]})});
  cases.push({name:'unknown-sizes',data:file({unknownSegment:true,tracks:[stereo],body:[
    elUnknown(I.Cluster,uint(I.Timecode,0),simpleBlock(1,0,true,[pcm(1024,36)]),simpleBlock(1,23,true,[pcm(1024,37)])),
    elUnknown(I.Cluster,uint(I.Timecode,46),simpleBlock(1,0,true,[pcm(1024,38)]),simpleBlock(1,23,true,[pcm(600,39)]))]})});
  const tags=el(I.Tags,
    el(I.Tag,el(I.Targets,uint(I.TargetTypeValue,50)),simpleTag('ARTIST','Someone'),simpleTag('LEAD_PERFORMER','Lead'),simpleTag('PART_NUMBER','7'),simpleTag('COMMENT','Hallo',str(I.TagLanguage,'ger')),simpleTag('COMMENT','Hello',str(I.TagLanguage,'eng'),uint(I.TagDefault,1)),simpleTag('PARENT','p',simpleTag('CHILD','c'))),
    el(I.Tag,el(I.Targets,uint(I.TargetTypeValue,50),str(I.TargetType,'ALBUM')),simpleTag('TITLE','The Album')),
    el(I.Tag,el(I.Targets,uint(I.TagTrackUID,1)),simpleTag('TRACK_NOTE','tn'),simpleTag('ENCODER','Lavc pcm_s16le')));
  cases.push({name:'tags',data:file({title:'Global Title',muxingApp:'Lavf63.1.102',duration:69,tracks:[pcmTrack({number:1,name:'Main Audio',language:'fre'})],body:[tags,cluster(0,simpleBlock(1,0,true,[pcm(1024,40)]),simpleBlock(1,23,true,[pcm(1024,41)]),simpleBlock(1,46,true,[pcm(1024,42)]))]})});
  // SeekHead entries are positions relative to the segment data: build the body first, then patch the Tags position in.
  {
    const clusters=cluster(0,simpleBlock(1,0,true,[pcm(1024,43)]),simpleBlock(1,23,true,[pcm(1024,44)]));
    const lateTags=el(I.Tags,el(I.Tag,el(I.Targets,uint(I.TargetTypeValue,50)),simpleTag('LATE','seekhead')));
    const orphanTags=el(I.Tags,el(I.Tag,el(I.Targets,uint(I.TargetTypeValue,50)),simpleTag('ORPHAN','ignored')));
    const seek=(position:number)=>el(I.SeekHead,el(I.Seek,bin(I.SeekID,Uint8Array.from([0x12,0x54,0xC3,0x67])),uint(I.SeekPosition,position)),el(I.Seek,bin(I.SeekID,Uint8Array.from([0x1C,0x53,0xBB,0x6B])),uint(I.SeekPosition,0)));
    const cues=el(I.Cues,el(I.CuePoint,uint(I.CueTime,0),el(I.CueTrackPositions,uint(I.CueTrack,1),uint(I.CueClusterPosition,0))));
    const info=el(I.Info,uint(I.TimecodeScale,1000000),str(I.MuxingApp,'Lavf'),str(I.WritingApp,'test'));
    const tracks=el(I.Tracks,pcmTrack({number:1,language:null}));
    let head=seek(0);for(let pass=0;pass<3;pass++)head=seek(head.length+info.length+tracks.length+cues.length+clusters.length);
    cases.push({name:'seekhead-late-tags',data:bytes([el(I.EBML,uint(0x4286,1),str(I.DocType,'matroska'),uint(I.DocTypeReadVersion,2)),el(I.Segment,head,info,tracks,cues,clusters,lateTags,orphanTags)])});
  }
  cases.push({name:'timescale',data:file({timecodeScale:100000,tracks:[stereo],body:[cluster(0,simpleBlock(1,0,true,[pcm(1024,45)]),simpleBlock(1,232,true,[pcm(1024,46)])),cluster(464,simpleBlock(1,0,true,[pcm(441,47)]))]})});
  cases.push({name:'negative-block',data:file({tracks:[stereo],body:[cluster(100,simpleBlock(1,-100,true,[pcm(1024,48)]),simpleBlock(1,-77,true,[pcm(1024,49)]),simpleBlock(1,-54,true,[pcm(1024,50)]))]})});
  cases.push({name:'void-crc',data:file({before:[el(I.Void,new Uint8Array(20))],tracks:[stereo],body:[el(I.Void,new Uint8Array(3)),el(0xC0,new Uint8Array(2)),
    el(I.Cluster,bin(I.CRC32,new Uint8Array(4)),uint(I.Timecode,0),el(I.Void,new Uint8Array(5)),simpleBlock(1,0,true,[pcm(1024,51)]),uint(0xA7,0),simpleBlock(1,23,true,[pcm(1024,52)]))]})});
  cases.push({name:'rawvideo-sar',data:file({tracks:[videoTrack({number:1,width:16,height:16,colourSpace:'I420',defaultDuration:40000000,display:[32,16,0]})],body:[cluster(0,...[0,40,80].map((t,i)=>simpleBlock(1,t,true,[pattern(384,60+i)])))]})});
  cases.push({name:'rawvideo-dar',data:file({tracks:[videoTrack({number:1,width:16,height:12,colourSpace:'Y800',defaultDuration:33366667,display:[4,3,3]})],body:[cluster(0,...[0,33,67,100].map((t,i)=>simpleBlock(1,t,true,[pattern(192,70+i)])))]})});
  cases.push({name:'rawvideo-blockgroup',data:file({tracks:[videoTrack({number:1,width:8,height:8,colourSpace:'RGBA',defaultDuration:40000000})],body:[cluster(0,blockGroup(block(1,0,0,[pattern(256,80)])),blockGroup(block(1,40,0,[pattern(256,81)]),uint(I.BlockDuration,80)),simpleBlock(1,120,false,[pattern(256,82)]))]})});
  cases.push({name:'two-audio',data:file({tracks:[pcmTrack({number:1,flagDefault:0}),pcmTrack({number:2,channels:1,rate:22050})],body:[cluster(0,simpleBlock(1,0,true,[pcm(1024,90)]),simpleBlock(2,0,true,[pcm(512,91,1)]),simpleBlock(1,23,true,[pcm(1024,92)]),simpleBlock(2,23,true,[pcm(512,93,1)]))]})});
  cases.push({name:'track-order',data:file({tracks:[pcmTrack({number:5,uid:9}),pcmTrack({number:2,uid:3,channels:1})],body:[cluster(0,simpleBlock(2,0,true,[pcm(512,94,1)]),simpleBlock(5,0,true,[pcm(256,95)]),simpleBlock(2,11,true,[pcm(512,96,1)]),simpleBlock(5,5,true,[pcm(256,97)]))]})});
  cases.push({name:'pcm-float-big',data:file({tracks:[pcmTrack({number:1,codecId:'A_PCM/INT/BIG',bitDepth:24,channels:1,rate:8000})],body:[cluster(0,simpleBlock(1,0,true,[pattern(3000,98)]),simpleBlock(1,125,true,[pattern(1500,99)]))]})});
  return cases;
}

/** Inputs Native demuxes in ways the port does not reproduce; Edge must refuse them before any output. */
export function refusedMatroskaCases():{readonly name:string;readonly data:Uint8Array;readonly message:RegExp}[]{
  const compressed=(algo:number)=>pcmTrack({number:1,extra:[el(I.ContentEncodings,el(I.ContentEncoding,el(I.ContentCompression,uint(I.ContentCompAlgo,algo))))]});
  const body=[cluster(0,simpleBlock(1,0,true,[pcm(256,1)]))];
  return [
    {name:'zlib',data:file({tracks:[compressed(0)],body}),message:/zlib ContentCompression/},
    {name:'lzo',data:file({tracks:[compressed(2)],body}),message:/lzo ContentCompression/},
    {name:'encrypted',data:file({tracks:[pcmTrack({number:1,extra:[el(I.ContentEncodings,el(I.ContentEncoding,uint(I.ContentEncodingType,1),el(I.ContentEncryption,uint(0x47E1,5),bin(0x47E2,Uint8Array.from([1,2,3,4])))))]})],body}),message:/ContentEncryption/},
    {name:'webm',data:file({docType:'webm',tracks:[pcmTrack({number:1})],body}),message:/WebM input is not implemented/},
    {name:'subtitle',data:file({tracks:[pcmTrack({number:1}),el(I.TrackEntry,uint(I.TrackNumber,2),uint(I.TrackUID,2),uint(I.TrackType,17),str(I.CodecID,'S_TEXT/UTF8'))],body}),message:/subtitle tracks/},
    {name:'unknown-track',data:file({tracks:[pcmTrack({number:1})],body:[cluster(0,simpleBlock(1,0,true,[pcm(256,1)]),simpleBlock(3,10,true,[pcm(256,2)]))]}),message:/unknown track numbers/},
    {name:'vp9',data:file({tracks:[videoTrack({number:1,codecId:'V_VP9',width:16,height:16})],body}),message:/vp9 tracks are not implemented/},
    {name:'video-no-duration',data:file({tracks:[videoTrack({number:1,width:8,height:8,colourSpace:'I420'})],body:[cluster(0,simpleBlock(1,0,true,[pattern(96,3)]),simpleBlock(1,40,true,[pattern(96,4)]))]}),message:/without a duration/},
    {name:'codec-delay',data:file({tracks:[pcmTrack({number:1,extra:[uint(0x56AA,6500000)]})],body}),message:/CodecDelay/},
    {name:'unknown-doctype',data:file({docType:'mka2',tracks:[pcmTrack({number:1})],body}),message:/unknown DocType|Unknown EBML doctype/},
  ];
}
