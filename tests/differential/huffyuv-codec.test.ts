import {it,expect,describe} from 'vitest';
import {createHuffyuvEncoder,createHuffyuvDecoder} from '@edge-ffmpeg/avcodec';
import type {HuffyuvCodec,HuffyuvPredictor} from '@edge-ffmpeg/avcodec';
import {pinnedReference} from '../helpers/reference-identity.js';
import {aviVideo,ffvhuffFormats,frameAt,huffyuvFormats,nativeEncodeAvi,patterns,rawFrames,runNative} from '../helpers/huffyuv-cases.js';
import type {Pattern} from '../helpers/huffyuv-cases.js';
pinnedReference();
const predictors=[['left',0],['plane',1],['median',2]] as const;
function compare(codec:HuffyuvCodec,pixelFormat:string,width:number,height:number,predictor:HuffyuvPredictor,context:boolean,pattern:Pattern,frames=3):number{
 const raw=rawFrames(pixelFormat,width,height,frames,pattern),label=`${codec} ${pixelFormat} ${width}x${height} pred${predictor} context${Number(context)} ${pattern}`;
 const native=nativeEncodeAvi(raw,codec,pixelFormat,width,height,['-pred',String(predictor),...(context?['-context','1']:[])]);
 expect(native.status,label+native.stderr).toBe(0);
 const parsed=aviVideo(native.output),encoder=createHuffyuvEncoder({codec,width,height,pixelFormat,predictor,context,maxPacketBytes:1<<24});
 expect(parsed.tag,label).toBe(codec==='huffyuv'?'HFYU':'FFVH');
 expect(Buffer.from(encoder.extradata),label).toEqual(Buffer.from(parsed.extradata));
 expect(parsed.bitCount,label).toBe(encoder.bitsPerCodedSample||24);
 expect(parsed.packets).toHaveLength(frames);
 // Native refuses (or leaves undefined) these decodes; the decoder refuses them too.
 const decodable=!(predictor===2&&pixelFormat==='yuv422p'&&width%4)&&!(pixelFormat==='yuva420p'&&((width|height)&1));
 if(!decodable)expect(()=>createHuffyuvDecoder({codec,width,height,extradata:parsed.extradata,bitsPerCodedSample:parsed.bitCount,maxFrameBytes:1<<26}),label).toThrow();
 const decoder=decodable?createHuffyuvDecoder({codec,width,height,extradata:parsed.extradata,bitsPerCodedSample:parsed.bitCount,maxFrameBytes:1<<26}):null;
 for(let f=0;f<frames;f++){
  const frame=frameAt(raw,pixelFormat,width,height,f),packet=encoder.encode(frame);
  expect(Buffer.from(packet),label+' frame'+f).toEqual(Buffer.from(parsed.packets[f]!));
  const decoded=decoder?.decode(parsed.packets[f]!);
  if(decoded&&decoded.pixelFormat===pixelFormat)for(const [p,plane]of decoded.planes.entries())expect(Buffer.from(plane),label+' decode plane'+p).toEqual(Buffer.from(frame.planes[p]!));
 }
 return frames;
}
const legacy=(pixelFormat:string)=>pixelFormat==='yuv420p'||pixelFormat==='yuv422p';
describe('HuffYUV/FFVHuff encoder packets and extradata match Native byte for byte',()=>{
 for(const pixelFormat of huffyuvFormats)for(const [name,predictor]of predictors){
  if(predictor===2&&pixelFormat!=='yuv422p')continue;
  it(`huffyuv ${pixelFormat} pred=${name}`,()=>{
   let count=0;
   for(const pattern of patterns)for(const [w,h]of [[64,48],[2,1],[6,5],[34,3],[130,9]] as const){if(predictor===2&&(w<4||h<2))continue;count+=compare('huffyuv',pixelFormat,w,h,predictor,false,pattern);}
   expect(count).toBeGreaterThan(0);
  });
 }
 for(const pixelFormat of ffvhuffFormats)for(const [name,predictor]of predictors)for(const context of [false,true]){
  if(predictor===2&&(pixelFormat==='rgb24'||pixelFormat==='bgra'))continue;
  it(`ffvhuff ${pixelFormat} pred=${name} context=${Number(context)}`,()=>{
   let count=0;
   for(const pattern of patterns)for(const [w,h]of [[64,48],[2,1],[7,5],[34,3],[130,9],[1,1]] as const){
    if(legacy(pixelFormat)&&(w&1))continue;
    if(predictor===2&&legacy(pixelFormat)&&(w<4||h<(pixelFormat==='yuv420p'?4:2)))continue;
    count+=compare('ffvhuff',pixelFormat,w,h,predictor,context,pattern,context?4:2);
   }
   expect(count).toBeGreaterThan(0);
  });
 }
});

/** Native-encoded fixtures (including -flags +ilme, which the CLI here does not expose) decoded by Native to rawvideo. */
function compareDecode(codec:HuffyuvCodec,pixelFormat:string,width:number,height:number,predictor:HuffyuvPredictor,options:readonly string[],pattern:Pattern):void{
 const frames=3,raw=rawFrames(pixelFormat,width,height,frames,pattern,5),label=`${codec} ${pixelFormat} ${width}x${height} pred${predictor} ${options.join(' ')} ${pattern}`;
 const native=nativeEncodeAvi(raw,codec,pixelFormat,width,height,['-pred',String(predictor),...options]);
 expect(native.status,label+native.stderr).toBe(0);
 const parsed=aviVideo(native.output),decoded=runNative(native.output,[],['-f','rawvideo'],'raw');
 expect(decoded.status,label+decoded.stderr).toBe(0);
 const decoder=createHuffyuvDecoder({codec,width,height,extradata:parsed.extradata,bitsPerCodedSample:parsed.bitCount,maxFrameBytes:1<<26}),chunks:Uint8Array[]=[];
 for(const packet of parsed.packets){const frame=decoder.decode(packet);for(const plane of frame.planes)chunks.push(plane);}
 expect(Buffer.concat(chunks),label).toEqual(Buffer.from(decoded.output));
}
describe('HuffYUV/FFVHuff decoder output matches Native rawvideo decoding of Native-encoded streams',()=>{
 const cases:[HuffyuvCodec,string,HuffyuvPredictor][]=[];
 for(const pixelFormat of huffyuvFormats)for(const [,predictor]of predictors)if(!(predictor===2&&pixelFormat!=='yuv422p'))cases.push(['huffyuv',pixelFormat,predictor]);
 for(const pixelFormat of ffvhuffFormats)for(const [,predictor]of predictors)if(!(predictor===2&&(pixelFormat==='rgb24'||pixelFormat==='bgra')))cases.push(['ffvhuff',pixelFormat,predictor]);
 for(const [codec,pixelFormat,predictor]of cases)it(`${codec} ${pixelFormat} pred=${predictor} progressive, interlaced and context`,()=>{
  let count=0;
  for(const options of [[],['-flags','+ilme'],...(codec==='ffvhuff'?[['-context','1'],['-context','1','-flags','+ilme']]:[])])for(const [w,h]of [[64,48],[8,6],[36,10],[128,pixelFormat==='yuva420p'?302:301]] as const){
   if(options.includes('+ilme')&&predictor===2&&pixelFormat==='yuv420p')continue;
   compareDecode(codec,pixelFormat,w,h,predictor,options,count%2?'noise':'smooth');count++;
  }
  expect(count).toBeGreaterThan(7);
 });
});
