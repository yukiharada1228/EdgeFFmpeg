import {beforeAll,describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createGifDecoder,GifDecodeError} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {createMediaBackend,gifDemuxPackets,probeGifStreamInfo} from '@edge-ffmpeg/avformat';
import type {GifDemuxerOptions} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {gifPalette,handCraftedGifs,nativeEncodedGifs} from '../helpers/gif-cases.js';
import {buildGif,indexPattern} from '../helpers/gif-fixtures.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe');
let fixtures:Map<string,Uint8Array>,root:string;
const fixtureFile=(name:string)=>join(root,name+'.gif');
beforeAll(()=>{
 root=mkdtempSync(join(tmpdir(),'edge-gif-diff-'));
 fixtures=new Map([...handCraftedGifs(),...nativeEncodedGifs(ffmpeg)]);
 for(const [name,data] of fixtures)writeFileSync(fixtureFile(name),data);
 return ()=>rmSync(root,{recursive:true,force:true});
},120000);
const reader=(data:Uint8Array,page=4096):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,page));}});
const run=(args:readonly string[])=>{const result=spawnSync(ffmpeg,['-nostdin','-v','error',...args],{timeout:30000,maxBuffer:1<<28});expect(result.error).toBeUndefined();return result;};
async function ours(data:Uint8Array,before:readonly string[],after:readonly string[],extra:readonly string[]=[]){
 const sink=collectingOutput(),input=reader(data);
 const engine=new FFmpeg({filesystem:{async openRead(path){if(path!=='/in.gif')throw new Error('Missing '+path);return input;},async openWrite(){return sink.output;}},backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:64<<20,maxBufferBytes:1<<20,maxCpuTimeMs:60000,maxPendingPackets:8}});
 const result=await engine.exec([...extra,...before,'-i','/in.gif',...after,'/out']);
 return {result,sink};
}
const demuxer=(format:'gif'|'gif_pipe'='gif'):GifDemuxerOptions=>({format,defaultDelay:10,ignoreLoop:true,frameRate:{num:25n,den:1n},numericProfile:referencePixelArithmetic()==='x86_64'?'linux-x64':'darwin-arm64',maxPacketBytes:1<<22,maxReadBytes:65536});
describe('GIF decoder, parser and demuxer against the pinned reference',()=>{
 it('decodes every fixture frame byte-exactly (bgra, one frame per packet, EOF ends decoding)',async()=>{
  let frames=0,names=0;
  for(const [name,data] of fixtures){
   const native=run(['-i',fixtureFile(name),'-fps_mode','passthrough','-f','rawvideo','-']);
   const info=await probeGifStreamInfo(reader(data),demuxer());if(typeof info==='string'){expect(native.status,name).not.toBe(0);continue;}
   const decoder=createGifDecoder({maxFrameBytes:1<<24}),planes:Uint8Array[]=[];
   for await(const packet of gifDemuxPackets(reader(data),demuxer(),info)){
    try{planes.push(decoder.decode(packet).planes[0]!);}catch(error){if(!(error instanceof GifDecodeError))throw error;if(error.code==='EOF')break;}
   }
   expect(Buffer.concat(planes).equals(native.stdout),name).toBe(true);frames+=planes.length;names++;
  }
  expect(names).toBeGreaterThanOrEqual(38);expect(frames).toBeGreaterThan(380);
 },120000);
 it('matches ffprobe packet timestamps, durations, sizes, positions and key flags (gif and gif_pipe)',async()=>{
  let packets=0;
  for(const [name,data] of fixtures)for(const format of ['gif','gif_pipe'] as const){
   const native=spawnSync(ffprobe,['-v','error','-f',format,'-show_entries','packet=pts,dts,duration,size,pos,flags','-of','csv=p=0',fixtureFile(name)],{timeout:30000});
   const info=await probeGifStreamInfo(reader(data),demuxer(format));if(typeof info==='string'){expect(native.stdout.toString(),name).toBe('');continue;}
   const lines:string[]=[];
   for await(const packet of gifDemuxPackets(reader(data),demuxer(format),info)){
    // gif_pipe (AVSTREAM_PARSE_FULL) reports parser->pos: the raw read that starts within the previous packet.
    const pos=packet.pos===null?'N/A':String(packet.pos);
    lines.push(`${packet.pts},${packet.dts},${packet.duration},${packet.data.length},${pos},${packet.flags&1?'K':'_'}__`);
   }
   expect(lines.join('\n'),`${format}/${name}`).toBe(native.stdout.toString().trim());packets+=lines.length;
  }
  expect(packets).toBeGreaterThan(780);
 },120000);
 it('matches ffprobe stream and format fields: r_frame_rate, avg_frame_rate, duration, nb_frames, aspect and comment',async()=>{
  let count=0;
  const field=(value:bigint|null,scale:bigint)=>value===null?'N/A':(Number(value)/Number(scale)).toFixed(6);
  for(const [name,data] of fixtures)for(const [format,extra] of [['gif',[]],['gif',['-default_delay','3']],['gif_pipe',[]],['gif_pipe',['-framerate','12']],['gif',['-ignore_loop','0']]] as const){
   const native=spawnSync(ffprobe,['-v','error',...extra,'-f',format,'-show_entries','stream=width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,time_base,start_time,duration_ts,duration,nb_frames:format=start_time,duration,bit_rate:format_tags=comment','-of','default=nw=1',fixtureFile(name)],{timeout:30000});
   const options={...demuxer(format),...(extra[0]==='-default_delay'?{defaultDelay:3}:{}),...(extra[0]==='-framerate'?{frameRate:{num:12n,den:1n}}:{}),...(extra[0]==='-ignore_loop'?{ignoreLoop:false}:{})};
   const info=await probeGifStreamInfo(reader(data),options);if(typeof info==='string'){expect(native.status,name).not.toBe(0);continue;}
   const sar=info.sampleAspectRatio,gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a,reduced=sar?`${sar.num/gcd(sar.num,sar.den)}:${sar.den/gcd(sar.num,sar.den)}`:'N/A';
   const tb=info.timeBase,lines=[`width=${info.width}`,`height=${info.height}`,`sample_aspect_ratio=${reduced}`,`r_frame_rate=${info.rFrameRate.num}/${info.rFrameRate.den}`,`avg_frame_rate=${info.avgFrameRate.num}/${info.avgFrameRate.den}`,`time_base=${tb.num}/${tb.den}`,
    `start_time=${info.startTime===null?'N/A':field(info.startTime*tb.num,tb.den)}`,`duration_ts=${info.duration===null?'N/A':info.duration}`,`duration=${info.duration===null?'N/A':field(info.duration*tb.num,tb.den)}`,`nb_frames=${info.nbFrames??'N/A'}`,
    `start_time=${info.startTime===null?'N/A':field(0n,1n)}`,`duration=${field(info.formatDuration,1000000n)}`,`bit_rate=${info.bitRate??'N/A'}`,...(info.comment!==null?[`TAG:comment=${info.comment}`]:[])];
   expect(lines.join('\n'),`${format}/${extra.join(' ')}/${name}`).toBe(native.stdout.toString().trim());count++;
  }
  expect(count).toBeGreaterThan(180);
 },180000);
});
describe('GIF command execution against the pinned reference',()=>{
 const outputs:readonly (readonly string[])[]=[
  ['-f','framecrc'],['-bitexact','-f','framecrc'],['-f','framemd5'],['-f','rawvideo'],['-pix_fmt','rgb24','-f','rawvideo'],['-pix_fmt','yuv420p','-f','framecrc'],['-pix_fmt','gray','-f','rawvideo'],
  ['-c:v','bmp','-f','image2pipe'],['-c:v','qoi','-f','image2pipe'],['-frames:v','3','-f','framecrc'],['-frames:v','0','-f','framecrc'],
 ];
 it('matches Native output bytes and exit status for every fixture and output (gif demuxer, automatic probing)',async()=>{
  let count=0;
  for(const [name,data] of fixtures)for(const after of outputs){
   // Extension-based detection is not modelled: a file without a leading signature is declared.
   const before=data[0]===0x47?[]:['-f','gif'],native=run([...before,'-i',fixtureFile(name),...after,'-']);
   const {result,sink}=await ours(data,before,after);const label=`${name}/${after.join(' ')}`;
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(native.status);
   if(native.status===0||native.status===69)expect(Buffer.from(sink.bytes()).equals(native.stdout),label).toBe(true);
   count++;
  }
  expect(count).toBe(fixtures.size*outputs.length);
 },600000);
 it('matches declared gif, gif_pipe and image2pipe demuxers, demuxer options and trans_color',async()=>{
  let count=0,skipped=0;
  const variants:readonly (readonly string[])[]=[['-f','gif'],['-f','gif_pipe'],['-f','gif_pipe','-framerate','10'],['-f','gif','-ignore_loop','0'],['-f','gif','-default_delay','50'],['-f','gif','-min_delay','0','-max_gif_delay','100'],['-trans_color','0x12345678'],['-f','gif_pipe','-trans_color','4278255360'],['-f','gif','-ignore_loop','false'],['-f','image2pipe'],['-f','image2pipe','-c:v','gif']];
  for(const [name,data] of fixtures)for(const variant of variants){
   // image2pipe codec detection needs the leading signature; other image decoders are outside this suite.
   if(data[0]!==0x47&&variant.length===2&&variant[1]==='image2pipe'){skipped++;continue;}
   const before=data[0]===0x47||variant.includes('-f')?variant:['-f','gif',...variant];
   for(const after of [['-frames:v','40','-f','framecrc'],['-frames:v','40','-f','rawvideo']]){
    const native=run([...before,'-i',fixtureFile(name),...after,'-']);
    const {result,sink}=await ours(data,before,after);const label=`${name}/${before.join(' ')}/${after.join(' ')}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(native.status);
    if(native.status===0||native.status===69)expect(Buffer.from(sink.bytes()).equals(native.stdout),label).toBe(true);
    count++;
   }
  }
  expect(skipped).toBe(1);expect(count).toBe((fixtures.size*variants.length-skipped)*2);
 },900000);
 it('matches Native refusals for malformed headers, option ranges and -xerror',async()=>{
  const gif=fixtures.get('disposal')!,cases:readonly [Uint8Array,readonly string[],readonly string[]][]=[
   [Uint8Array.from([1,2,3,4,5,6,7,8,9,10,11,12,13,14]),['-f','gif'],[]],
   [Uint8Array.from([0x47,0x49,0x46,0x38,0x39,0x61,0,0,1,0,0,0,0]),['-f','gif'],[]],
   [new Uint8Array(0),['-f','gif'],[]],
   [gif,['-default_delay','7000'],[]],[gif,['-min_delay','-1'],[]],[gif,['-max_gif_delay','65536'],[]],
   [gif,['-ignore_loop','2'],[]],[gif,['-trans_color','-1'],[]],[gif,['-trans_color','4294967296'],[]],
   [fixtures.get('no-palette')!,[],['-xerror']],[fixtures.get('bad-code-size')!,[],['-xerror']],[fixtures.get('no-palette')!,[],[]],
   [fixtures.get('bad-code-size')!,[],['-max_error_rate','0.1']],
  ];
  let count=0;
  for(const [data,before,extra] of cases){
   const file=join(root,'malformed.gif');writeFileSync(file,data);
   const native=run([...extra,...before,'-i',file,'-f','framecrc','-']),{result,sink}=await ours(data,before,['-f','framecrc'],extra);
   const label=`${before.join(' ')} ${extra.join(' ')} ${data.length}`;
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(native.status);
   // Open-time refusals create nothing; decode-time failures publish what Native wrote.
   if(sink.committed)expect(Buffer.from(sink.bytes()).equals(native.stdout),label).toBe(true);else expect(native.stdout.length,label).toBe(0);
   if([187,183,222,234].includes(result.exitCode)&&!extra.length)expect(sink.committed,label).toBe(false);
   count++;
  }
  expect(count).toBe(cases.length);
 },120000);

 it('frames concatenated GIFs whose second signature straddles a read boundary like Native (gif 1024, gif_pipe 4096)',async()=>{
  let count=0;
  for(const [size,shift] of [[60,2],[200,3],[400,1],[120,0]] as const){
   const a=buildGif({width:size,height:size,globalPalette:gifPalette,frames:[{width:size,height:size,indices:indexPattern(size,size,16),gce:{delay:4}},{width:4,height:4,indices:indexPattern(4,4,16,1),gce:{delay:4}}]});
   const b=buildGif({width:size,height:size,globalPalette:gifPalette,frames:[{width:8,height:8,indices:indexPattern(8,8,16,2),gce:{delay:6}},{width:4,height:4,indices:indexPattern(4,4,16,3),gce:{delay:6}}]});
   // A comment extension pads the first GIF so the next signature starts shift bytes before a 1024 boundary.
   let left=(1024-((a.length+shift)%1024))%1024;if(left>0&&left<4)left+=1024;const comment:number[]=[];
   if(left){comment.push(0x21,0xfe);for(let body=left-3;body>1;){const n=Math.min(255,body-1);comment.push(n,...new Array<number>(n).fill(65));body-=n+1;}comment.push(0);}
   const data=Uint8Array.from([...a.subarray(0,a.length-1),...comment,0x3b,...b]),file=join(root,'straddle.gif');writeFileSync(file,data);
   for(const format of ['gif','gif_pipe'] as const){
    const native=spawnSync(ffprobe,['-v','error','-f',format,'-show_entries','packet=pts,duration,size,flags','-of','csv=p=0',file]).stdout.toString().trim();
    const info=await probeGifStreamInfo(reader(data),demuxer(format));if(typeof info==='string')throw new Error(info);
    const lines:string[]=[];for await(const packet of gifDemuxPackets(reader(data),demuxer(format),info))lines.push(`${packet.pts},${packet.duration},${packet.data.length},${packet.flags&1?'K':'_'}__`);
    expect(lines.join('\n'),`${format}/${size}/${shift}`).toBe(native);
    const rendered=run(['-f',format,'-i',file,'-f','framecrc','-']),{result,sink}=await ours(data,['-f',format],['-f','framecrc']);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(rendered.status);expect(Buffer.from(sink.bytes()).equals(rendered.stdout),`framecrc ${format}/${size}/${shift}`).toBe(true);count++;
   }
  }
  expect(count).toBe(8);
 },120000);
});
