import {describe,expect,it} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {FFmpeg,ExecutionError} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {parseArgv} from '@edge-ffmpeg/cli';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {encodeBmp,encodePnm,encodeQoi} from '@edge-ffmpeg/avcodec';
import {image2CodecForPath,image2CodecTags,image2FileName,image2FrameFilename,image2MuxerExtension,image2MuxerExtensions,image2NextNumber,image2NumberTest,image2PatternWidth,image2SelectedByPath,image2ShadowedExtensions} from '@edge-ffmpeg/containers';
import {attachImage2Output,avMatchName,claimImage2Output,image2Encoders,isImage2Output,openImage2Sequence,prepareImage2Output} from '../../packages/avformat/src/image2-output.js';

/** IMG_TAGS and the ff_image2_muxer extension list, read from the pinned sources. */
function pinnedTables(){
  const img2=readFileSync('upstream/ffmpeg/libavformat/img2.c','utf8'),img2enc=readFileSync('upstream/ffmpeg/libavformat/img2enc.c','utf8');
  const tags=[...img2.matchAll(/TAG\((\w+),\s*([\w-]*)\s*\)/g)].map(match=>[match[1]!.toLowerCase(),match[2]!] as const).filter(([codec])=>codec!=='none'&&codec!=='codecid');
  const muxer=/ff_image2_muxer = \{[\s\S]*?\.p\.extensions\s*=\s*((?:"[^"]*"\s*)+),/.exec(img2enc)![1]!;
  return {tags,extensions:[...muxer.matchAll(/"([^"]*)"/g)].map(match=>match[1]!).join('').split(',')};
}
/**
 * Naive restatement of ff_bprint_get_frame_filename, written from the C loop: a percent sign, digits, then one
 * conversion character; %% is a literal, %d prints with printf's "%0*" PRId64 (width + 1 for a negative number).
 */
function naiveFilename(path:string,number:bigint,multiple:boolean):string|null{
  const bytes=[...path];let i=0,out='',seen=false;
  while(true){
    if(i>=bytes.length)break;
    const c=bytes[i++]!;
    if(c!=='%'){out+=c;continue;}
    let nd=0;
    while(i<bytes.length&&/[0-9]/.test(bytes[i]!)){if(nd>=Math.floor(2147483647/10)-255)return null;nd=nd*10+Number(bytes[i++]);}
    const conversion=i<bytes.length?bytes[i++]!:'\0';
    if(conversion==='%'){out+='%';continue;}
    if(conversion!=='d')return null;
    if(!multiple&&seen)return null;
    seen=true;
    if(number<0n)nd+=1;
    // printf("%0*lld", nd, n): the sign occupies one column of the zero-padded field.
    let text=(number<0n?-number:number).toString();
    const width=number<0n?nd-1:nd;while(text.length<width)text='0'+text;
    out+=(number<0n?'-':'')+text;
  }
  return seen?out:null;
}
const lcg=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};

describe('image2 naming',()=>{
  it('expands patterns exactly like the naive ff_bprint_get_frame_filename restatement',()=>{
    const fixed=['f_%03d.bmp','%d','a%%_%d','%5%x%d','%','x%','%x','%%','%%d','%d%d','a%d_%d.png','%0d','%1d','%10d','%%%d','%-d','%+d','% d','%ld','%3%','p%2%%d','plain.bmp','é%d.ppm','%4096d'];
    const numbers=[0n,1n,7n,-1n,-7n,99n,100n,2147483647n,-2147483648n,9223372036854775807n,-9223372036854775807n];
    let checked=0;
    for(const path of fixed)for(const number of numbers)for(const multiple of [true,false]){
      expect(image2FrameFilename(path,number,multiple),`${path} ${number} ${multiple}`).toBe(naiveFilename(path,number,multiple));checked++;
    }
    const next=lcg(25),alphabet=['%','d','0','1','3','9','%','x','.','b','_','d','%','5'];
    for(let n=0;n<20000;n++){
      const length=1+next()%9;let path='';for(let i=0;i<length;i++)path+=alphabet[next()%alphabet.length];
      const number=BigInt((next()%2001)-1000),multiple=(next()&1)===1;
      if(image2PatternWidth(path)>4096){if(naiveFilename(path,number,multiple)!==null)expect(()=>image2FrameFilename(path,number,multiple)).toThrow(RangeError);checked++;continue;}
      expect(image2FrameFilename(path,number,multiple),`${path} ${number}`).toBe(naiveFilename(path,number,multiple));checked++;
    }
    expect(checked).toBe(20000+fixed.length*numbers.length*2);
    // The width parser fails once nd reaches INT_MAX / 10 - 255 before another digit; the count-only number test never builds the text.
    expect(image2NumberTest('%214748108d')).toBe(true);expect(image2NumberTest('%214748109d')).toBe(true);expect(image2NumberTest('%2147481090d')).toBe(false);expect(image2NumberTest('%9999999999999d')).toBe(false);
    expect(()=>image2FrameFilename('%4097d',1n,true)).toThrow(RangeError);expect(image2FrameFilename('%4097%%d',1n,true)).toBe('%1');
    expect(image2PatternWidth('a%04d_%12d%%_%99%')).toBe(12);expect(image2PatternWidth('none')).toBe(0);
  });
  it('tests numbered patterns, guesses codecs and selects the image2 muxer from the pinned tables',()=>{
    const {tags,extensions}=pinnedTables();
    expect(image2CodecTags.map(([codec,extension])=>[codec,extension])).toEqual(tags.map(([codec,extension])=>[codec,extension]));
    expect([...image2MuxerExtensions]).toEqual(extensions);
    // str2id returns the first match, case-insensitively, after the last dot.
    for(const [,extension] of tags){const first=tags.find(([,name])=>name===extension)![0];for(const name of [`a.${extension}`,`x%03d.${extension.toUpperCase()}`,`d.ir/b.${extension}`])expect(image2CodecForPath(name),name).toBe(first);}
    expect(image2CodecForPath('x.pic')).toBe('qdraw');expect(image2CodecForPath('noext')).toBeNull();expect(image2CodecForPath('a.bmp.xyz')).toBeNull();expect(image2CodecForPath('a.bmp/')).toBeNull();
    for(const extension of extensions){expect(image2MuxerExtension(`one.${extension}`)).toBe(true);expect(image2MuxerExtension(`ONE.${extension.toUpperCase()}`)).toBe(true);}
    expect(image2MuxerExtension('x.pnm')).toBe(false);expect(image2SelectedByPath('x.pnm')).toBe(false);expect(image2SelectedByPath('x%d.pnm')).toBe(true);expect(image2SelectedByPath('x%d.avi')).toBe(false);
    expect(image2SelectedByPath('a_%d_%d.raw')).toBe(false);expect(image2SelectedByPath('a_%d.raw')).toBe(true);expect(image2SelectedByPath('one.qoi')).toBe(true);expect(image2SelectedByPath('one.wav')).toBe(false);
    // av_guess_format keeps the first muxer of allformats.c order on equal extension scores: image2 extensions an earlier muxer lists go to it.
    const directory='upstream/ffmpeg/libavformat/',order=[...readFileSync(directory+'allformats.c','utf8').matchAll(/extern const FFOutputFormat ff_(\w+)_muxer;/g)].map(match=>match[1]!);
    const listed=new Map<string,string[]>();
    for(const file of readdirSync(directory).filter(name=>name.endsWith('.c')))for(const match of readFileSync(directory+file,'utf8').matchAll(/FFOutputFormat ff_(\w+)_muxer\s*=\s*\{([\s\S]*?)\n\};/g)){
      const list=/\.p\.extensions\s*=\s*((?:"[^"]*"\s*)+)/.exec(match[2]!);if(list)listed.set(match[1]!,[...list[1]!.matchAll(/"([^"]*)"/g)].map(part=>part[1]!).join('').split(','));
    }
    const earlier=order.slice(0,order.indexOf('image2'));
    expect(extensions.filter(extension=>earlier.some(name=>listed.get(name)?.includes(extension)))).toEqual([...image2ShadowedExtensions]);expect([...image2ShadowedExtensions]).toEqual(['avif']);
    for(const name of ['one.avif','ONE.AVIF','f%d.avif','x%03d.AvIf','d.ir/a.avif'])expect(image2SelectedByPath(name),name).toBe(false);
    expect(image2MuxerExtension('one.avif')).toBe(true);expect(image2SelectedByPath('x.avif.bmp')).toBe(true);expect(image2SelectedByPath('x.bmp.avif')).toBe(false);
    expect(image2NumberTest('a%d')).toBe(true);expect(image2NumberTest('a%d%d')).toBe(false);expect(image2NumberTest('a%%')).toBe(false);
  });
  it('chooses the img2enc.c write_packet file name for counters, pts, -update and the no-pattern fallback',()=>{
    const base={update:false,framePts:false,startNumber:1};
    expect(image2FileName('f%03d.bmp',base,1,99n)).toEqual({ok:true,name:'f001.bmp',warning:false});
    expect(image2FileName('f%03d.bmp',{...base,framePts:true},5,-3n)).toEqual({ok:true,name:'f-003.bmp',warning:false});
    expect(image2FileName('f.bmp',{...base,framePts:true},1,0n)).toEqual({ok:false,message:'Cannot write filename by pts of the frames.'});
    expect(image2FileName('f%d.bmp',{...base,update:true,framePts:true},3,4n)).toEqual({ok:true,name:'f%d.bmp',warning:false});
    expect(image2FileName('one.bmp',base,1,0n)).toEqual({ok:true,name:'one.bmp',warning:true});
    expect(image2FileName('one.bmp',base,2,1n)).toMatchObject({ok:false,message:/Cannot write more than one file with the same name/});
    expect(image2FileName('one.bmp',{...base,startNumber:0},0,0n)).toMatchObject({ok:true,warning:true});
    expect(image2NextNumber(2147483647)).toBe(-2147483648);expect(image2NextNumber(-1)).toBe(0);expect(image2NextNumber(41)).toBe(42);
    expect(image2FileName('a%d.bmp',base,-2147483648,0n)).toMatchObject({name:'a-2147483648.bmp'});
  });
});

const parse=(text:string):ParsedCommand=>parseArgv(text.split(' '));
describe('image2 command preparation',()=>{
  it('selects image2 outputs, codecs and muxer options like av_guess_format / av_guess_codec and the AVOption parser',()=>{
    expect(isImage2Output({url:'/f%03d.bmp',options:[]})).toBe(true);expect(isImage2Output({url:'/f.bmp',options:[{name:'-f',value:'image2pipe'}]})).toBe(false);
    expect(isImage2Output({url:'/noext',options:[{name:'-f',value:'image2'}]})).toBe(true);expect(isImage2Output({url:'/a.avi',options:[]})).toBe(false);
    expect(isImage2Output({url:'/a.avif',options:[]})).toBe(false);expect(isImage2Output({url:'/a.avif',options:[{name:'-f',value:'image2'}]})).toBe(true);
    expect(prepareImage2Output(parse('-f rawvideo -s 2x2 -i /in /out.wav'),'darwin-arm64')).toBeNull();
    const prepared=prepareImage2Output(parse('-f rawvideo -s 2x2 -i /in -frames:v 2 -start_number 1e1 -update 0 -frame_pts on -strftime no -atomic_writing 0 /f%d.pnm'),'darwin-arm64')!;
    expect(prepared.request).toEqual({url:'/f%d.pnm',codec:'ppm',update:false,framePts:true,startNumber:10});
    expect(prepared.command.outputs[0]!.options).toEqual([{name:'-frames:v',value:'2'},{name:'-f',value:'image2pipe'},{name:'-c:v',value:'ppm'}]);
    expect(prepareImage2Output(parse('-f rawvideo -s 2x2 -i /in -f image2 -vcodec qoi /x'),'darwin-arm64')!.command.outputs[0]!.options).toEqual([{name:'-f',value:'image2pipe'},{name:'-c:v',value:'qoi'}]);
    for(const [value,expected] of [['1.5',2],['2.5',2],['0x10',16],['max',2147483647],['default',1],['min',0],['none',0]] as const)expect(prepareImage2Output(parse(`-f rawvideo -s 2x2 -i /in -start_number ${value} /f%d.bmp`),'darwin-arm64')!.request.startNumber,value).toBe(expected);
    for(const [value,expected] of [['1',true],['TRUE',true],['y',true],['enabled',true],['off',false],['+1',true]] as const)expect(prepareImage2Output(parse(`-f rawvideo -s 2x2 -i /in -update ${value} /f.bmp`),'darwin-arm64')!.request.update,value).toBe(expected);
    for(const [value,expected] of [['',false],['  0',false],[' \t1',true]] as const)expect(prepareImage2Output({global:[],inputs:[{url:'/in',options:[{name:'-f',value:'rawvideo'}]}],outputs:[{url:'/f.bmp',options:[{name:'-update',value}]}]},'darwin-arm64')!.request.update,JSON.stringify(value)).toBe(expected);
    // Invalid values are kept for write_header time: the overwrite check precedes them, as in native.
    for(const [option,status] of [['-update 2',234],['-update auto',234],['-update maybe',234],['-frame_pts -1',234],['-start_number -1',222],['-start_number 2147483648',222],['-start_number abc',234],['-start_number nan',234]] as const){
      const request=prepareImage2Output(parse(`-f rawvideo -s 2x2 -i /in ${option} /f%d.bmp`),'darwin-arm64')!.request;
      expect(request.failure,option).toBeInstanceOf(ExecutionError);expect(request.failure!.exitCode,option).toBe(status);
    }
    expect([...image2Encoders]).toEqual(['bmp','mjpeg','pam','pbm','pgm','pgmyuv','ppm','qoi','tiff','targa','sgi','sunrast','pcx','dpx']);
    // av_guess_codec's image2 default and the .jpg/.jpeg tag select the mjpeg encoder.
    for(const text of ['-f rawvideo -s 2x2 -i /in /x%d.jpg','-f rawvideo -s 2x2 -i /in -f image2 /x','-f rawvideo -s 2x2 -i /in /x.JPEG'])expect(prepareImage2Output(parse(text),'darwin-arm64')!.request.codec,text).toBe('mjpeg');
  });
  it('matches av_match_name, including values spanning commas, against a naive restatement',()=>{
    // Naive avstring.c: for each entry, the value equals the remaining list over max(entry length, value length) characters (ASCII case folded).
    const fold=(text:string)=>text.replace(/[A-Z]/g,letter=>letter.toLowerCase());
    const naive=(name:string,names:string)=>{
      for(let start=0;start<names.length;){
        const negate=names[start]==='-',from=start+(negate?1:0),comma=names.indexOf(',',start),end=comma<0?names.length:comma,entry=end-from,span=Math.max(entry,name.length),width=Math.max(3,entry);
        if(fold(name).slice(0,span)===fold(names.slice(from)).slice(0,span)||'ALL'.slice(0,width)===names.slice(from).slice(0,width))return !negate;
        start=comma<0?names.length:comma+1;
      }
      return false;
    };
    const lists=['true,y,yes,enable,enabled,on','false,n,no,disable,disabled,off'];
    for(const [value,expected] of [['y,yes',true],['Y,YES',true],['true,',true],['yes,enable',true],['true,y,yes,enable,enabled,on',true],['true,y,yes,enable,enabled,on,',false],['yes,no',false],[',yes',false],['y,x',false],['',false],['ye',false]] as const)expect(avMatchName(value,lists[0]!),value).toBe(expected);
    expect(avMatchName('No,Disable',lists[1]!)).toBe(true);expect(avMatchName('x','-x,y')).toBe(false);expect(avMatchName('z','a,ALL')).toBe(true);expect(avMatchName('z','a,all')).toBe(false);
    expect(avMatchName('\u0130',"i")).toBe(false);expect(avMatchName('YES',lists[0]!)).toBe(true);
    const next=lcg(77),alphabet=['y','e','s',',','Y','n','o','t','r','u','-','A','L','x'];let checked=0;
    for(let n=0;n<20000;n++){
      const word=(length:number)=>{let text='';for(let i=0;i<length;i++)text+=alphabet[next()%alphabet.length];return text;};
      const name=word(next()%6),names=next()%3===0?lists[next()%2]!:word(1+next()%10);
      expect(avMatchName(name,names),`${name} | ${names}`).toBe(naive(name,names));checked++;
    }
    expect(checked).toBe(20000);
    for(const [value,expected] of [['y,yes',true],['true,',true],['false,no',false],['No,Disable',false]] as const)expect(prepareImage2Output(parse(`-f rawvideo -s 2x2 -i /in -update ${value} /f.bmp`),'darwin-arm64')!.request.update,value).toBe(expected);
    for(const value of ['yes,no','n,true',',yes','auto,x','0,1'])expect(prepareImage2Output(parse(`-f rawvideo -s 2x2 -i /in -update ${value} /f.bmp`),'darwin-arm64')!.request.failure?.exitCode,value).toBe(234);
  });
  it('refuses scoped-out requests before any I/O',()=>{
    const refusals:readonly (readonly [string,RegExp])[]=[
      ['-f rawvideo -s 2x2 -i /in /x%d.png',/png encoder is not implemented \(the pinned reference build has no png encoder\)/],
      ['-f rawvideo -s 2x2 -i /in /x%d.y',/split_planes/],['-f rawvideo -s 2x2 -i /in -c:v copy /x%d.bmp',/stream copy/],['-f rawvideo -s 2x2 -i /in /x%d.xwd',/xwd encoder is not implemented; implemented: bmp/],
      ['-f rawvideo -s 2x2 -i /in -strftime 1 /x%Y.bmp',/strftime/],['-f rawvideo -s 2x2 -i /in -atomic_writing yes /x%d.bmp',/atomic_writing/],['-f rawvideo -s 2x2 -i /in -protocol_opts truncate=0 /x%d.bmp',/protocol_opts/],
      ['-f rawvideo -s 2x2 -i /in /x%5000d.bmp',/pattern widths above 4096/],['-i /in.y4m /x%d.bmp',/declared rawvideo input/],['-f rawvideo -s 2x2 -i /in /a%d.bmp /b%d.bmp',/one input and one output/],
      ['-f rawvideo -s 2x2 -i /in -filter_complex null /x%d.bmp',/-filter_complex/],
      ['-f rawvideo -s 2x2 -i /in -c:v bmp /one.avif',/avif muxer \(chosen for a \.avif output name without -f\) is not implemented/],['-f rawvideo -s 2x2 -i /in -c:v qoi /f%d.AVIF',/avif muxer/],['-f rawvideo -s 2x2 -i /in /d.avif',/avif muxer/],
    ];
    for(const [text,message] of refusals){let error:unknown;try{prepareImage2Output(parse(text),'darwin-arm64');}catch(caught){error=caught;}expect(error,text).toBeInstanceOf(ExecutionError);expect((error as ExecutionError).code,text).toBe('unsupported-command');expect((error as Error).message,text).toMatch(message);}
  });
});

/** In-memory filesystem recording every open, write, commit and abort. */
function memoryFileSystem(files:Map<string,Uint8Array>,options:{failOpen?:string;failCommit?:string}={}){
  const events:string[]=[];
  const filesystem:VirtualFileSystem={
    async outputExists(path){return files.has(path);},
    async openRead(path){const data=files.get(path);if(!data)throw new Error('missing '+path);return {size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}} satisfies ReadHandle;},
    async openWrite(path,writeOptions){
      events.push(`open ${path} ${writeOptions?.overwrite===true}`);if(path===options.failOpen)throw new ExecutionError('output-parent-not-found','Output parent not found: '+path,{exitCode:254});
      const chunks:Uint8Array[]=[];
      return {async write(chunk){events.push(`write ${path} ${chunk.length}`);chunks.push(chunk.slice());},async commit(){if(path===options.failCommit)throw new Error('commit failed');events.push(`commit ${path}`);files.set(path,Uint8Array.from(chunks.flatMap(chunk=>[...chunk])));},async abort(){events.push(`abort ${path}`);}} satisfies WriteHandle;
    }
  };
  return {filesystem,events};
}
const frame=(width:number,height:number,salt:number)=>Uint8Array.from({length:width*height*3},(_,i)=>(i*29+salt*71)&255);
const rgb=(width:number,height:number,data:Uint8Array,pixelFormat='rgb24'):VideoFrameData=>({width,height,pixelFormat,planes:[data],linesizes:[width*3],pts:null,metadata:{}});
const limits={maxFrameBytes:1<<16,maxPacketBytes:1<<16,maxResidentBytes:1<<20};
const budget={maxResidentBytes:1<<22,maxBufferBytes:128,maxPendingPackets:8,maxCpuTimeMs:10000};
describe('image2 sequences through the media backend',()=>{
  it('publishes each image as its own output, in order, with bounded writes and native encoder bytes',async()=>{
    const frames=[frame(4,3,1),frame(4,3,2),frame(4,3,3)],files=new Map([['/in.rgb',Uint8Array.from(frames.flatMap(data=>[...data]))]]),{filesystem,events}=memoryFileSystem(files);
    const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget});
    const raw=['-f','rawvideo','-pixel_format','bgr24','-s','4x3','-i','/in.rgb'];
    const bmp=await ffmpeg.exec(['-y',...raw,'-start_number','8','/seq/f%02d.bmp']);
    expect(bmp.exitCode,JSON.stringify(bmp.diagnostics)).toBe(0);expect(bmp.outputs).toEqual(['/seq/f08.bmp','/seq/f09.bmp','/seq/f10.bmp']);
    // One file at a time: open, bounded writes, commit, before the next image opens.
    const order=events.filter(event=>!event.startsWith('write')).map(event=>event.split(' ').slice(0,2).join(' '));
    expect(order).toEqual(['open /seq/f08.bmp','commit /seq/f08.bmp','open /seq/f09.bmp','commit /seq/f09.bmp','open /seq/f10.bmp','commit /seq/f10.bmp']);
    expect(events.filter(event=>event.startsWith('open')).every(event=>event.endsWith('true'))).toBe(true);
    expect(Math.max(...events.filter(event=>event.startsWith('write')).map(event=>Number(event.split(' ')[2])))).toBeLessThanOrEqual(budget.maxBufferBytes);
    for(const [index,data] of frames.entries())expect(files.get(`/seq/f${String(8+index).padStart(2,'0')}.bmp`)).toEqual(encodeBmp(rgb(4,3,data,'bgr24'),limits).data);
    const qoi=await ffmpeg.exec(['-y','-f','rawvideo','-pixel_format','rgb24','-s','4x3','-i','/in.rgb','-frame_pts','1','/seq/q%d.qoi']);
    expect(qoi.outputs).toEqual(['/seq/q0.qoi','/seq/q1.qoi','/seq/q2.qoi']);
    for(const [index,data] of frames.entries())expect(files.get(`/seq/q${index}.qoi`)).toEqual(encodeQoi(rgb(4,3,data),limits).data);
    const ppm=await ffmpeg.exec(['-y','-f','rawvideo','-pixel_format','rgb24','-s','4x3','-i','/in.rgb','-update','1','/seq/last.ppm']);
    expect(ppm.outputs).toEqual(['/seq/last.ppm']);expect(files.get('/seq/last.ppm')).toEqual(encodePnm(rgb(4,3,frames[2]!),'ppm',limits).data);
  });
  it('keeps the images already written when a later image fails, like native',async()=>{
    const files=new Map([['/in.rgb',Uint8Array.from([...frame(2,2,1),...frame(2,2,2),...frame(2,2,3)])]]),{filesystem}=memoryFileSystem(files,{failOpen:'/f3.bmp'});
    const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget:{...budget,maxBufferBytes:4096}});
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','2x2','-i','/in.rgb'];
    const same=await ffmpeg.exec(['-y',...raw,'/one.bmp']);
    expect(same.exitCode).toBe(234);expect(same.outputs).toEqual(['/one.bmp']);
    expect(same.diagnostics.map(entry=>entry.code)).toEqual(['image2-warning','image2-warning','invalid-arguments']);expect(same.diagnostics.at(-1)!.message).toMatch(/Cannot write more than one file with the same name/);
    const opened=await ffmpeg.exec(['-y',...raw,'/f%d.bmp']);
    expect(opened.exitCode).toBe(254);expect(opened.outputs).toEqual(['/f1.bmp','/f2.bmp']);
    const pts=await ffmpeg.exec(['-y',...raw,'-frame_pts','1','/pts.bmp']);
    expect(pts.exitCode).toBe(234);expect(pts.outputs).toEqual([]);expect(files.has('/pts.bmp')).toBe(false);
    const commit=memoryFileSystem(new Map(files),{failCommit:'/c2.bmp'});
    const failing=await new FFmpeg({filesystem:commit.filesystem,backend:createMediaBackend({pixelArithmetic:"scalar"}),budget:{...budget,maxBufferBytes:4096}}).exec(['-y',...raw,'/c%d.bmp']);
    expect(failing.exitCode).toBe(1);expect(failing.outputs).toEqual(['/c1.bmp']);expect(commit.events).toContain('abort /c2.bmp');
  });
  it('checks the overwrite policy once for a single name, fails write_header option errors before any file, and honours cancellation',async()=>{
    const files=new Map([['/in.rgb',frame(2,2,1)],['/one.bmp',Uint8Array.of(9)]]),{filesystem,events}=memoryFileSystem(files);
    const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget});
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','2x2','-i','/in.rgb'];
    const kept=await ffmpeg.exec(['-n',...raw,'/one.bmp']);expect(kept.exitCode).toBe(0);expect(kept.outputs).toEqual([]);expect(files.get('/one.bmp')).toEqual(Uint8Array.of(9));
    const both=await ffmpeg.exec(['-y','-n',...raw,'/one.bmp']);expect(both.exitCode).toBe(234);
    const numbered=await ffmpeg.exec(['-y','-n',...raw,'/n%d.bmp']);expect(numbered.exitCode).toBe(0);expect(numbered.outputs).toEqual(['/n1.bmp']);
    // The overwrite check precedes write_header's option failure.
    const policyFirst=await ffmpeg.exec(['-n',...raw,'-start_number','-5','/one.bmp']);expect(policyFirst.exitCode).toBe(0);
    for(const [option,value,status] of [['-start_number','-5',222],['-update','7',234]] as const){
      const before=events.length,result=await ffmpeg.exec(['-y',...raw,option,value,'/bad%d.bmp']);
      expect(result.exitCode,option).toBe(status);expect(result.outputs).toEqual([]);expect(events.slice(before).filter(event=>event.startsWith('open'))).toEqual([]);
    }
    const controller=new AbortController();controller.abort(new Error('stop'));
    const cancelled=await ffmpeg.exec(['-y',...raw,'/cancel%d.bmp'],{signal:controller.signal});
    expect(cancelled.exitCode).toBe(1);expect(cancelled.diagnostics.at(-1)!.code).toBe('cancelled');expect([...files.keys()].some(key=>key.startsWith('/cancel'))).toBe(false);
  });
  it('refuses the image2 URL on paths that do not claim the sequence and keeps other paths untouched',async()=>{
    const files=new Map<string,Uint8Array>(),{filesystem}=memoryFileSystem(files);
    const context={filesystem,signal:new AbortController().signal,budget};
    const request=prepareImage2Output(parse('-f rawvideo -s 2x2 -i /in /f%d.bmp'),'darwin-arm64')!.request,attached=attachImage2Output(context,request);
    await expect(attached.filesystem.openWrite('/f%d.bmp')).rejects.toThrow(/image2 output is not implemented for this input or execution path/);
    await expect(attached.filesystem.openWrite('/other.bin')).resolves.toBeDefined();
    expect(claimImage2Output(attached,'/elsewhere')).toBeNull();expect(claimImage2Output(context,'/f%d.bmp')).toBeNull();
    expect(claimImage2Output(attached,'/f%d.bmp')).toBe(request);
    const sequence=await openImage2Sequence(attached,request,{overwrite:true,noOverwrite:false});
    await sequence.write(Uint8Array.of(1,2,3),0n);await sequence.write(Uint8Array.of(4),1n);
    expect(sequence.outputs).toEqual(['/f1.bmp','/f2.bmp']);expect(files.get('/f2.bmp')).toEqual(Uint8Array.of(4));
    expect(()=>sequence.published(new Error('late'))).toThrow(expect.objectContaining({publishedOutputs:['/f1.bmp','/f2.bmp'],exitCode:1}));
  });
});
