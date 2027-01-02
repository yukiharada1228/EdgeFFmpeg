// SPDX-License-Identifier: LGPL-2.1-or-later
// DV profiles and the DIF block layout, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/dv_profile.c (dv_profiles, the audio shuffle tables, ff_dv_frame_profile, av_dv_codec_profile2),
// libavcodec/dv.c (dv_calc_mb_coordinates, ff_dv_init_dynamic_tables) and libavcodec/dv_internal.h
// (dv_work_pool_size, dv_calculate_mb_xy). See ../../NOTICE-DV.

export type DvPixelFormat='yuv411p'|'yuv420p'|'yuv422p';
export interface DvRational {readonly num:number;readonly den:number}
/** AVDVProfile. */
export interface DvProfile {
 /** Index in dv_profiles. */
 readonly index:number;
 readonly dsf:number;
 readonly videoStype:number;
 readonly frameSize:number;
 readonly difsegSize:number;
 readonly nDifchan:number;
 readonly timeBase:DvRational;
 readonly ltcDivisor:number;
 readonly height:number;
 readonly width:number;
 /** Sample aspect ratios for 4:3 and 16:9. */
 readonly sar:readonly [DvRational,DvRational];
 readonly pixelFormat:DvPixelFormat;
 /** Blocks per macroblock. */
 readonly bpm:number;
 /** AC block sizes, in bits. */
 readonly blockSizes:readonly number[];
 readonly audioStride:number;
 /** Minimum audio samples per frame for 48, 44.1 and 32 kHz. */
 readonly audioMinSamples:readonly [number,number,number];
 readonly audioSamplesDist:readonly number[];
 readonly audioShuffle:readonly (readonly number[])[];
}

/** DV_PROFILE_BYTES: bytes needed to determine the profile (6 DIF blocks). */
export const DV_PROFILE_BYTES=6*80;
/** DV_MAX_FRAME_SIZE (1080i50). */
export const DV_MAX_FRAME_SIZE=576000;
/** DV_TIMESCALE_VIDEO and DV_TIMESCALE_AUDIO (the demuxer stream time bases). */
export const DV_TIMESCALE_VIDEO=60000;
export const DV_TIMESCALE_AUDIO=14112000;
/** DVPackType values used by the decoder and the demuxer. */
export const DV_AUDIO_SOURCE=0x50,DV_AUDIO_CONTROL=0x51,DV_VIDEO_CONTROL=0x61,DV_TIMECODE=0x13;

const rows=(table:readonly number[][])=>Object.freeze(table.map(row=>Object.freeze(row)));
const SHUFFLE_525=rows([
 [0,30,60,20,50,80,10,40,70],[6,36,66,26,56,86,16,46,76],[12,42,72,2,32,62,22,52,82],[18,48,78,8,38,68,28,58,88],[24,54,84,14,44,74,4,34,64],
 [1,31,61,21,51,81,11,41,71],[7,37,67,27,57,87,17,47,77],[13,43,73,3,33,63,23,53,83],[19,49,79,9,39,69,29,59,89],[25,55,85,15,45,75,5,35,65],
]);
const SHUFFLE_625=rows([
 [0,36,72,26,62,98,16,52,88],[6,42,78,32,68,104,22,58,94],[12,48,84,2,38,74,28,64,100],[18,54,90,8,44,80,34,70,106],[24,60,96,14,50,86,4,40,76],[30,66,102,20,56,92,10,46,82],
 [1,37,73,27,63,99,17,53,89],[7,43,79,33,69,105,23,59,95],[13,49,85,3,39,75,29,65,101],[19,55,91,9,45,81,35,71,107],[25,61,97,15,51,87,5,41,77],[31,67,103,21,57,93,11,47,83],
]);
const SIZES_2550=Object.freeze([112,112,112,112,80,80,0,0]),SIZES_100=Object.freeze([80,80,80,80,80,80,64,64]);
const NTSC={timeBase:{num:1001,den:30000},ltcDivisor:30,audioStride:90,audioMinSamples:[1580,1452,1053] as const,audioSamplesDist:[1600,1602,1602,1602,1602],audioShuffle:SHUFFLE_525};
const PAL={timeBase:{num:1,den:25},ltcDivisor:25,audioStride:108,audioMinSamples:[1896,1742,1264] as const,audioSamplesDist:[1920,1920,1920,1920,1920],audioShuffle:SHUFFLE_625};
const SD={width:720,bpm:6,blockSizes:SIZES_2550},HD={bpm:8,blockSizes:SIZES_100};
const SAR_525:[DvRational,DvRational]=[{num:8,den:9},{num:32,den:27}],SAR_625:[DvRational,DvRational]=[{num:16,den:15},{num:64,den:45}];
type Entry=Omit<DvProfile,'index'>;
const entries:Entry[]=[
 {dsf:0,videoStype:0x0,frameSize:120000,difsegSize:10,nDifchan:1,...NTSC,height:480,...SD,sar:SAR_525,pixelFormat:'yuv411p'},
 {dsf:1,videoStype:0x0,frameSize:144000,difsegSize:12,nDifchan:1,...PAL,height:576,...SD,sar:SAR_625,pixelFormat:'yuv420p'},
 {dsf:1,videoStype:0x0,frameSize:144000,difsegSize:12,nDifchan:1,...PAL,height:576,...SD,sar:SAR_625,pixelFormat:'yuv411p'},
 {dsf:0,videoStype:0x4,frameSize:240000,difsegSize:10,nDifchan:2,...NTSC,height:480,...SD,sar:SAR_525,pixelFormat:'yuv422p'},
 {dsf:1,videoStype:0x4,frameSize:288000,difsegSize:12,nDifchan:2,...PAL,height:576,...SD,sar:SAR_625,pixelFormat:'yuv422p'},
 {dsf:0,videoStype:0x14,frameSize:480000,difsegSize:10,nDifchan:4,...NTSC,height:1080,width:1280,...HD,sar:[{num:1,den:1},{num:3,den:2}],pixelFormat:'yuv422p'},
 {dsf:1,videoStype:0x14,frameSize:576000,difsegSize:12,nDifchan:4,...PAL,height:1080,width:1440,...HD,sar:[{num:1,den:1},{num:4,den:3}],pixelFormat:'yuv422p'},
 {dsf:0,videoStype:0x18,frameSize:240000,difsegSize:10,nDifchan:2,...NTSC,timeBase:{num:1001,den:60000},ltcDivisor:60,height:720,width:960,...HD,sar:[{num:1,den:1},{num:4,den:3}],pixelFormat:'yuv422p'},
 // 720p50: the audio fields of dv_profile.c mix the 525 stride and shuffle with the 625 sample counts.
 {dsf:1,videoStype:0x18,frameSize:288000,difsegSize:12,nDifchan:2,...PAL,timeBase:{num:1,den:50},ltcDivisor:50,audioStride:90,audioShuffle:SHUFFLE_625,height:720,width:960,...HD,sar:[{num:1,den:1},{num:4,den:3}],pixelFormat:'yuv422p'},
 {dsf:1,videoStype:0x1,frameSize:144000,difsegSize:12,nDifchan:1,...PAL,height:576,...SD,sar:SAR_625,pixelFormat:'yuv420p'},
];
/** dv_profiles, in order. */
export const DV_PROFILES:readonly DvProfile[]=Object.freeze(entries.map((entry,index)=>Object.freeze({index,...entry})));

export const dvProfileIsHd=(p:DvProfile)=>(p.videoStype&0x10)!==0;
export const dvProfileIs1080i50=(p:DvProfile)=>p.videoStype===0x14&&p.dsf===1;
export const dvProfileIs720p50=(p:DvProfile)=>p.videoStype===0x18&&p.dsf===1;

/**
 * ff_dv_frame_profile for a raw DV frame (no codec context: the SL25 codec tag case never applies). `sys` is the profile
 * of the previous frame, or null.
 */
export function dvFrameProfile(sys:DvProfile|null,frame:Uint8Array,bufSize:number=frame.length):DvProfile|null{
 if(bufSize<DV_PROFILE_BYTES||frame.length<DV_PROFILE_BYTES)return null;
 const dsf=(frame[3]!&0x80)>>7,stype=frame[80*5+48+3]!&0x1f,pal=(frame[80*5+48+3]!&0x20)!==0;
 // 576i50 25Mbps 4:1:1 is a special case (the APT field).
 if(dsf===1&&stype===0&&(frame[4]!&0x07))return DV_PROFILES[2]!;
 // PAL DV files with dsf 0 (trac #8333, #2177): the pal flag and the buffer size.
 if(dsf===0&&pal&&stype===DV_PROFILES[1]!.videoStype&&bufSize===DV_PROFILES[1]!.frameSize)return DV_PROFILES[1]!;
 for(const profile of DV_PROFILES)if(dsf===profile.dsf&&stype===profile.videoStype)return profile;
 // The old profile on a frame of its size: corrupted input.
 if(sys&&bufSize===sys.frameSize)return sys;
 // QuickTime 3 files (trac #217).
 if((frame[3]!&0x7f)===0x3f&&frame[80*5+48+3]===0xff)return DV_PROFILES[dsf]!;
 return null;
}

/** DVwork_chunk: the first DIF block of a video segment (in 80-byte units) and its five macroblock coordinates. */
export interface DvWorkChunk {readonly bufOffset:number;readonly mbCoordinates:Uint16Array}

const OFF=[2,6,8,0,4],SHUF1=[36,18,54,0,72],SHUF2=[24,12,36,0,48],SHUF3=[18,9,27,0,36];
const L_START=[0,4,9,13,18,22,27,31,36,40],L_START_SHUFFLED=[9,4,13,0,18];
const SERPENT1=[0,1,2,2,1,0,0,1,2,2,1,0,0,1,2,2,1,0,0,1,2,2,1,0,0,1,2];
const SERPENT2=[0,1,2,3,4,5,5,4,3,2,1,0,0,1,2,3,4,5,5,4,3,2,1,0,0,1,2,3,4,5];
const REMAP:readonly (readonly [number,number])[]=[
 [0,0],[0,0],[0,0],[0,0],[0,0],[0,1],[0,2],[0,3],[10,0],[10,1],[10,2],[10,3],[20,0],[20,1],[20,2],[20,3],[30,0],[30,1],[30,2],
 [30,3],[40,0],[40,1],[40,2],[40,3],[50,0],[50,1],[50,2],[50,3],[60,0],[60,1],[60,2],[60,3],[70,0],[70,1],[70,2],[70,3],[0,64],[0,65],[0,66],
 [10,64],[10,65],[10,66],[20,64],[20,65],[20,66],[30,64],[30,65],[30,66],[40,64],[40,65],[40,66],[50,64],[50,65],[50,66],[60,64],[60,65],[60,66],[70,64],[70,65],
 [70,66],[0,67],[20,67],[40,67],[60,67],
];

/** dv_calc_mb_coordinates. */
function calcMbCoordinates(d:DvProfile,chan:number,seq:number,slot:number,tbl:Uint16Array):void{
 for(let m=0;m<5;m++){
  let x=0,y=0,blk=0,i=0,k=0;
  switch(d.width){
  case 1440:
   blk=(chan*11+seq)*27+slot;
   if(chan===0&&seq===11){
    x=m*27+slot;
    if(x<90)y=0;
    else{x=(x-90)*2;y=67;}
   }else{
    i=(4*chan+blk+OFF[m]!)%11;
    k=Math.trunc(blk/11)%27;
    x=SHUF1[m]!+(chan&1)*9+k%9;
    y=(i*3+Math.trunc(k/9))*2+(chan>>1)+1;
   }
   tbl[m]=(x<<1)|(y<<9);
   break;
  case 1280:
   blk=(chan*10+seq)*27+slot;
   i=(4*chan+Math.trunc(seq/5)+2*blk+OFF[m]!)%10;
   k=Math.trunc(blk/5)%27;
   x=SHUF1[m]!+(chan&1)*9+k%9;
   y=(i*3+Math.trunc(k/9))*2+(chan>>1)+4;
   if(x>=80){
    x=REMAP[y]![0]+((x-80)<<(y>59?1:0));
    y=REMAP[y]![1];
   }
   tbl[m]=(x<<1)|(y<<9);
   break;
  case 960:
   blk=(chan*10+seq)*27+slot;
   i=(4*chan+Math.trunc(seq/5)+2*blk+OFF[m]!)%10;
   k=Math.trunc(blk/5)%27+(i&1)*3;
   x=SHUF2[m]!+k%6+6*(chan&1);
   y=L_START[i]!+Math.trunc(k/6)+45*(chan>>1);
   tbl[m]=(x<<1)|(y<<9);
   break;
  case 720:
   switch(d.pixelFormat){
   case 'yuv422p':
    x=SHUF3[m]!+Math.trunc(slot/3);
    y=SERPENT1[slot]!+((((seq+OFF[m]!)%d.difsegSize)<<1)+chan)*3;
    tbl[m]=(x<<1)|(y<<8);
    break;
   case 'yuv420p':
    x=SHUF3[m]!+Math.trunc(slot/3);
    y=SERPENT1[slot]!+((seq+OFF[m]!)%d.difsegSize)*3;
    tbl[m]=(x<<1)|(y<<9);
    break;
   case 'yuv411p':
    i=(seq+OFF[m]!)%d.difsegSize;
    k=slot+(m===1||m===2?3:0);
    x=L_START_SHUFFLED[m]!+Math.trunc(k/6);
    y=SERPENT2[k]!+i*6;
    if(x>21)y=y*2-i*6;
    tbl[m]=(x<<2)|(y<<8);
    break;
   }
   break;
  default:
   break;
  }
 }
}

/** dv_work_pool_size. */
export function dvWorkPoolSize(d:DvProfile):number{
 let size=d.nDifchan*d.difsegSize*27;
 if(dvProfileIs1080i50(d))size-=3*27;
 if(dvProfileIs720p50(d))size-=4*27;
 return size;
}

/** ff_dv_init_dynamic_tables: the work chunks of one frame of the profile. */
export function dvWorkChunks(d:DvProfile):readonly DvWorkChunk[]{
 const chunks:DvWorkChunk[]=[];
 let p=0;
 for(let c=0;c<d.nDifchan;c++){
  for(let s=0;s<d.difsegSize;s++){
   p+=6;
   for(let j=0;j<27;j++){
    p+=j%3===0?1:0;
    if(!(dvProfileIs1080i50(d)&&c!==0&&s===11)&&!(dvProfileIs720p50(d)&&s>9)){
     const mbCoordinates=new Uint16Array(5);
     calcMbCoordinates(d,c,s,j,mbCoordinates);
     chunks.push(Object.freeze({bufOffset:p,mbCoordinates}));
    }
    p+=5;
   }
  }
 }
 return Object.freeze(chunks);
}

/** dv_calculate_mb_xy: [mb_x, mb_y] in units of 8 pixels. */
export function dvMbXY(sys:DvProfile,buf:Uint8Array,chunk:DvWorkChunk,m:number):[number,number]{
 const coordinate=chunk.mbCoordinates[m]!;
 const mbX=coordinate&0xff;
 let mbY=coordinate>>8;
 // 720p frames are split in half; the odd half-frame (chan 2, 3) is displaced.
 if(sys.height===720&&!(buf[1]!&0x0c))mbY-=mbY>17?18:-72;
 return [mbX,mbY];
}
