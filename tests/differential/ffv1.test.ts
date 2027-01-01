import {describe,it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createFfv1Encoder,createFfv1Decoder,Ffv1EncoderError,Ffv1DataError,Ffv1UnsupportedError} from '@edge-ffmpeg/avcodec';
import {pinnedReference} from '../helpers/reference-identity.js';
import {ffv1Formats,ffv1Frame,ffv1Expected,ffv1Profiles,ffv1Budget,nativeFfv1Encode,nativeFfv1Decode,withFfv1Dir,concat,framePixels} from '../helpers/ffv1-cases.js';
import type {Ffv1CaseFormat,Ffv1Pattern} from '../helpers/ffv1-cases.js';
pinnedReference();

const sequence:readonly Ffv1Pattern[]=['gradient','noise','stripes','flat','noise'];
function frames(pixel:Ffv1CaseFormat,width:number,height:number,count=sequence.length){return Array.from({length:count},(_,i)=>ffv1Frame(pixel,width,height,sequence[i%sequence.length]!,i+1));}

/** Encode with the Edge API and compare extradata + every packet byte and key flag with Native. */
function expectEncoderParity(pixel:Ffv1CaseFormat,width:number,height:number,args:readonly string[],config:object,extension='nut',count=sequence.length){
 withFfv1Dir(dir=>{
  const input=frames(pixel,width,height,count),native=nativeFfv1Encode(dir,concat(input.map(f=>f.wire)),pixel,width,height,args,extension),label=`${pixel} ${width}x${height} ${args.join(' ')} ${extension}`;
  if(native.status!==0){
   // Native refused at encoder initialization: the Edge encoder must refuse with the same message.
   const message=/\[ffv1 @ [^\]]*\] (.*)/.exec(native.stderr)?.[1];expect(message,label+native.stderr).toBeDefined();
   expect(()=>createFfv1Encoder({width,height,pixelFormat:pixel,...config,...ffv1Budget}),label).toThrow(message!);return;
  }
  const encoder=createFfv1Encoder({width,height,pixelFormat:pixel,...config,...ffv1Budget});
  expect(encoder.extradata===null?null:Buffer.from(encoder.extradata),label).toEqual(native.extradata===null?null:Buffer.from(native.extradata));
  expect(native.packets.length,label).toBe(count);
  input.forEach((frame,index)=>{const packet=encoder.encode(frame.frame);expect(Buffer.from(packet.data),`${label} packet ${index}`).toEqual(Buffer.from(native.packets[index]!.data));expect(packet.keyFrame,`${label} key ${index}`).toBe(native.packets[index]!.key);});
 });
}

describe('FFV1 encoder packets and extradata match Native',()=>{
 for(const profile of ffv1Profiles)it.each(ffv1Formats.flatMap(pixel=>[[64,48],[63,37]].map(([w,h])=>({pixel,w:w!,h:h!}))))(`${profile.name} %j`,({pixel,w,h})=>{
  expectEncoderParity(pixel,w,h,profile.args,profile.config);
 },60000);
 it.each([[1,1],[2,1],[1,2],[2,2],[3,5],[17,5],[8,3],[33,2],[352,288],[353,289],[800,600]].flatMap(([w,h])=>(['yuv420p','yuv444p','gray','bgra'] as const).map(pixel=>({pixel,w:w!,h:h!}))))('geometry %j default and level 1 range coder',({pixel,w,h})=>{
  // Sizes that leave Native without a valid automatic slice layout must be refused identically.
  withFfv1Dir(dir=>{
   const frame=ffv1Frame(pixel,w,h,'noise',3),native=nativeFfv1Encode(dir,frame.wire,pixel,w,h,[]);
   if(native.status!==0){expect(native.stderr).toContain('Unsupported number 0 of slices requested');expect(()=>createFfv1Encoder({width:w,height:h,pixelFormat:pixel,...ffv1Budget})).toThrow('Unsupported number 0 of slices requested');return;}
   expectEncoderParity(pixel,w,h,[],{},'nut',2);
  });
  expectEncoderParity(pixel,w,h,['-level','1','-coder','1'],{level:1,coder:1},'nut',2);
 },60000);
 it('chooses Native slice layouts for large frames (720p default, golomb and range coder)',()=>{
  expectEncoderParity('yuv420p',1280,720,[],{},'nut',2);
  expectEncoderParity('yuv420p',1280,720,['-coder','1','-context','1'],{coder:1,context:1},'nut',2);
  expectEncoderParity('yuv420p',1280,720,['-level','1'],{level:1},'nut',2);
 },120000);
});

describe('FFV1 in Native Matroska and AVI: CodecPrivate/extradata and packets',()=>{
 const containerProfiles=ffv1Profiles.filter(profile=>['default','level1','level3','coder1-context1','slices4','level0-context1','gop3-coder2','level2-experimental'].includes(profile.name));
 for(const extension of ['mkv','avi'])for(const profile of containerProfiles)it.each(['yuv420p','yuva420p','gray','bgr0'] as const)(`${extension} ${profile.name} %s`,pixel=>{
  expectEncoderParity(pixel,48,32,profile.args,profile.config,extension);
 },60000);
});

describe('FFV1 decoder matches Native on Native-produced Matroska',()=>{
 const decodeProfiles=ffv1Profiles.filter(profile=>!['qtable8bit'].includes(profile.name));
 for(const profile of decodeProfiles)it.each(ffv1Formats.flatMap(pixel=>[[64,48],[63,37]].map(([w,h])=>({pixel,w:w!,h:h!}))))(`${profile.name} %j`,({pixel,w,h})=>{
  withFfv1Dir(dir=>{
   const input=frames(pixel,w,h),native=nativeFfv1Encode(dir,concat(input.map(f=>f.wire)),pixel,w,h,profile.args,'mkv'),label=`${pixel} ${w}x${h} ${profile.name}`;
   if(native.status!==0){expect(native.stderr).toContain('Unsupported number 4 of slices');return;}
   const decoder=createFfv1Decoder({width:w,height:h,extradata:native.extradata,...ffv1Budget}),reference=nativeFfv1Decode(native.file,pixel),frameBytes=input[0]!.wire.length;
   expect(reference.length).toBe(frameBytes*input.length);
   native.packets.forEach((packet,index)=>{
    const frame=decoder.decode(packet.data);
    expect(frame.pixelFormat).toBe(pixel);expect(frame.keyFrame).toBe(packet.key);
    expect(Buffer.from(framePixels(frame)),`${label} frame ${index}`).toEqual(Buffer.from(reference.subarray(index*frameBytes,(index+1)*frameBytes)));
    expect(Buffer.from(framePixels(frame)),`${label} lossless ${index}`).toEqual(Buffer.from(ffv1Expected(pixel,input[index]!.wire)));
   });
  });
 },60000);
 it.each(ffv1Formats)('framemd5 of decoded Native mkv frames (%s, default and level 1)',pixel=>{
  for(const args of [[],['-level','1','-coder','1']])withFfv1Dir(dir=>{
   const input=frames(pixel,40,30),native=nativeFfv1Encode(dir,concat(input.map(f=>f.wire)),pixel,40,30,args,'mkv');expect(native.status).toBe(0);
   const md5=spawnSync('.build/reference/ffmpeg',['-nostdin','-v','error','-threads','1','-i',native.file,'-f','framemd5','pipe:1'],{timeout:60000});expect(md5.status).toBe(0);
   const lines=String(md5.stdout).split('\n').filter(line=>/^0,/.test(line)),decoder=createFfv1Decoder({width:40,height:30,extradata:native.extradata,...ffv1Budget});
   expect(lines).toHaveLength(input.length);
   native.packets.forEach((packet,index)=>{const pixels=framePixels(decoder.decode(packet.data)),fields=lines[index]!.split(',').map(field=>field.trim());expect(Number(fields[4])).toBe(pixels.length);expect(createHash('md5').update(pixels).digest('hex')).toBe(fields[5]);});
  });
 },60000);
 it('refuses Native streams outside the 8-bit version 0-3 subset',()=>{
  withFfv1Dir(dir=>{
   for(const [pixel,args,bytes] of [['yuv420p',['-level','4','-strict','-2'],16*16*3/2],['yuv420p10le',[],16*16*3],['gray16le',['-level','1'],16*16*2],['rgb48le',[],16*16*6],['ya8',[],16*16*2]] as const){
    const native=nativeFfv1Encode(dir,new Uint8Array(bytes).map((_,i)=>(i*37)&255),pixel,16,16,args,'mkv');expect(native.status,pixel+native.stderr).toBe(0);
    expect(()=>{const decoder=createFfv1Decoder({width:16,height:16,extradata:native.extradata,...ffv1Budget});decoder.decode(native.packets[0]!.data);},pixel).toThrow(Ffv1UnsupportedError);
   }
  });
 });
 it('refuses tiny version 2 frames whose upstream slice header Native cannot decode either',()=>{
  withFfv1Dir(dir=>{
   const frame=ffv1Frame('yuv444p',1,1,'noise'),native=nativeFfv1Encode(dir,frame.wire,'yuv444p',1,1,['-level','2','-strict','-2'],'mkv');expect(native.status).toBe(0);
   const md5=spawnSync('.build/reference/ffmpeg',['-nostdin','-v','error','-i',native.file,'-f','framemd5','pipe:1'],{timeout:60000});expect(String(md5.stdout).split('\n').filter(line=>/^0,/.test(line))).toHaveLength(0);
   expect(()=>createFfv1Decoder({width:1,height:1,extradata:native.extradata,...ffv1Budget}).decode(native.packets[0]!.data)).toThrow('Invalid FFV1 slice position');
  });
 });
 it('refuses damaged slices that Native conceals with a CRC error',()=>{
  withFfv1Dir(dir=>{
   const input=frames('yuv420p',64,48,2),native=nativeFfv1Encode(dir,concat(input.map(f=>f.wire)),'yuv420p',64,48,[],'mkv');expect(native.status).toBe(0);
   const damaged=native.packets[0]!.data.slice();damaged[20]=damaged[20]!^0x55;
   const decoder=createFfv1Decoder({width:64,height:48,extradata:native.extradata,...ffv1Budget});
   expect(()=>decoder.decode(damaged)).toThrow(Ffv1DataError);expect(()=>decoder.decode(damaged)).toThrow('slice CRC mismatch');
  });
 });
});

describe('FFV1 encoder initialization refusals match Native',()=>{
 it.each([
  {args:['-level','2'],config:{level:2},message:'Version 2 or 4 needed for requested features but version 2 or 4 is experimental and not enabled'},
  {args:['-level','4'],config:{level:4},message:'Version 2 or 4 needed for requested features but version 2 or 4 is experimental and not enabled'},
  {args:['-level','1','-slices','4'],config:{level:1,slices:4},message:'Version 2 needed for requested features but 1 requested'},
  {args:['-level','0','-slices','6'],config:{level:0,slices:6},message:'Version 3 needed for requested features but 0 requested'},
  {args:['-slices','5'],config:{slices:5},message:'Unsupported number 5 of slices requested, please specify a supported number with -slices (ex:4,6,9,12,16, ...)'},
  {args:['-slices','7','-coder','1'],config:{slices:7,coder:1},message:'Unsupported number 7 of slices requested'},
  {args:['-slicecrc','2'],config:{sliceCrc:2},message:'Version 2 or 4 needed for requested features but version 2 or 4 is experimental and not enabled'}
 ])('$args',({args,config,message})=>{
  withFfv1Dir(dir=>{const frame=ffv1Frame('yuv420p',64,48,'noise'),native=nativeFfv1Encode(dir,frame.wire,'yuv420p',64,48,args);expect(native.status).not.toBe(0);expect(native.stderr).toContain(message);});
  expect(()=>createFfv1Encoder({width:64,height:48,pixelFormat:'yuv420p',...config,...ffv1Budget})).toThrow(message);
 });
 it('refuses version 4, high bit depths, Bayer and float formats that Native encodes',()=>{
  withFfv1Dir(dir=>{
   for(const [pixel,args] of [['yuv420p',['-level','4','-strict','-2']],['yuv420p10le',[]],['gbrpf32le',['-strict','-2']],['bayer_rggb16le',['-strict','-2']]] as const){const bytes=pixel==='yuv420p'?ffv1Frame('yuv420p',16,16,'noise').wire:new Uint8Array(16*16*(pixel==='gbrpf32le'?12:pixel==='bayer_rggb16le'?2:3));const native=nativeFfv1Encode(dir,bytes,pixel,16,16,args);expect(native.status,pixel+native.stderr).toBe(0);}
  });
  expect(()=>createFfv1Encoder({width:16,height:16,pixelFormat:'yuv420p',level:4,strict:-2,...ffv1Budget})).toThrow('version 4 encoding is not supported');
  for(const pixel of ['yuv420p10le','gbrpf32le','bayer_rggb16le','gbrp','rgb24'])expect(()=>createFfv1Encoder({width:16,height:16,pixelFormat:pixel,...ffv1Budget})).toThrow(Ffv1EncoderError);
 });
});
