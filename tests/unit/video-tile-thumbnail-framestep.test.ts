import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createFramestepConverter,createThumbnailConverter,createTileConverter,framestepClock,initTile,padColorBytes,padNativePixelFormats,parseFramestepOptions,parseThumbnailOptions,parseTileOptions,
 thumbnailBestFrame,thumbnailClock,thumbnailHistogram,thumbnailPixelFormats,tileClock,tileGeometry,tilePixelFormats,videoOperator,chainOnlyVideoOperator,supportsVideoPath,VideoFilterParseError,THUMBNAIL_HIST_SIZE} from '@edge-ffmpeg/avfilter';
import type {BufferedRateConverter,TileSettings,VideoRateOutput} from '@edge-ffmpeg/avfilter';
const tb={num:1n,den:10n},fr={num:10n,den:1n},EOF=-541478725;
const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('no failure');};
/** Seeded bytes. */
const noise=(length:number,seed:number)=>Uint8Array.from({length},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
const picture=(format:string,width:number,height:number,seed:number):VideoFrameData=>{const layout=pixelLayout(format,width,height),data=noise(layout.bytes,seed);return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:null,metadata:{}};};
type Held={readonly id:number;readonly picture:VideoFrameData;readonly duration:bigint};
const options=(released:number[],geometry?:{format:string;width:number;height:number})=>({bytes:(held:Held)=>held.picture.planes.reduce((sum,plane)=>sum+plane.length,0),duration:(held:Held)=>held.duration,video:(held:Held)=>held.picture,release:(held:Held)=>{released.push(held.id);},...(geometry?{geometry,maxFrameBytes:1<<20}:{})});
function drive(converter:BufferedRateConverter<Held>,frames:readonly Held[],pts:(index:number)=>bigint,statusPts:bigint|null){
 const out:VideoRateOutput<Held>[]=[];for(const [index,frame]of frames.entries())for(const output of converter.push(frame,pts(index)))out.push(output);
 const end=converter.end(statusPts);for(const output of end.frames)out.push(output);
 return {out,status:end.statusPts};
}
it('parses framestep, thumbnail and tile options like ff_filter_opt_parse with Native statuses',()=>{
 expect(parseFramestepOptions(null)).toEqual({name:'framestep',step:1});
 expect(parseFramestepOptions('3').step).toBe(3);expect(parseFramestepOptions('step=2.5').step).toBe(2);expect(parseFramestepOptions('step=3.5').step).toBe(4);expect(parseFramestepOptions(' step = max ').step).toBe(2147483647);
 expect(failure(()=>parseFramestepOptions('0'))).toEqual({message:"Error applying option 'step' to filter 'framestep': Result too large",exitCode:222,diagnostic:'invalid-arguments'});
 expect(failure(()=>parseFramestepOptions('x')).exitCode).toBe(234);expect(failure(()=>parseFramestepOptions('foo=1')).exitCode).toBe(8);expect(failure(()=>parseFramestepOptions('2:3'))).toEqual({message:"No option name near '3'",exitCode:234,diagnostic:'invalid-arguments'});
 expect(failure(()=>parseFramestepOptions('enable=1'))).toEqual({message:'framestep timeline (enable) is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
 // Native option errors win over the timeline refusal (enable is applied without error, then init fails).
 expect(failure(()=>parseFramestepOptions('enable=1:step=0')).exitCode).toBe(222);
 expect(parseThumbnailOptions(null)).toEqual({name:'thumbnail',n:100,log:32});expect(parseThumbnailOptions('3:quiet')).toEqual({name:'thumbnail',n:3,log:-8});expect(parseThumbnailOptions('log=verbose:n=2:n=5')).toEqual({name:'thumbnail',n:5,log:40});
 expect(failure(()=>parseThumbnailOptions('1')).exitCode).toBe(222);expect(failure(()=>parseThumbnailOptions('log=bogus')).exitCode).toBe(234);
 expect(failure(()=>parseThumbnailOptions('n=65537')).message).toBe('thumbnail batch sizes above 65536 frames are not implemented');
 const tile=parseTileOptions(null);expect(tile).toEqual({columns:6,rows:5,nbFrames:30,margin:0,padding:0,color:[0,0,0,255],overlap:0,initPadding:0,start:0});
 expect(parseTileOptions('3x2:4:1:2:red@0.5:9:1')).toEqual({columns:3,rows:2,nbFrames:4,margin:1,padding:2,color:[255,0,0,127],overlap:3,initPadding:1,start:1});
 expect(parseTileOptions('layout=2x2:init_padding=4').start).toBe(0);expect(parseTileOptions('layout=vga').columns).toBe(640);
 expect(parseTileOptions('2x2:color=#10203040').color).toEqual([0x10,0x20,0x30,0x40]);expect(parseTileOptions('2x2:color=AliceBlue').color).toEqual([240,248,255,255]);
 expect(failure(()=>parseTileOptions('2x2:nb_frames=5'))).toEqual({message:'nb_frames must be less than or equal to 2x2=4',exitCode:234,diagnostic:'invalid-arguments'});
 expect(failure(()=>parseTileOptions('100000x100000')).message).toBe('Tile size 100000x100000 is insane.');
 expect(failure(()=>parseTileOptions('70000x70000:padding=1024')).message).toBe('Tile size 70000x70000 is insane.');
 expect(failure(()=>parseTileOptions('2x2:color=nope')).exitCode).toBe(234);expect(failure(()=>parseTileOptions('2x2:margin=1025')).exitCode).toBe(222);
 expect(failure(()=>parseTileOptions('2x2:enable=1'))).toEqual({message:"Timeline ('enable' option) not supported with filter 'tile'",exitCode:176,diagnostic:'invalid-arguments'});
 for(const [args,message]of [['none','tile layout=none is not implemented'],['2x2:color=random','tile color=random (a random colour) is not implemented'],['2x2:margin=1+1','Only numeric tile margin values are implemented'],["2x2:margin='1'",'Quoted or escaped tile options are not implemented'],['2x2:threads=2','tile generic option threads is not implemented']] as const)
  expect(failure(()=>parseTileOptions(args)),args).toEqual({message,exitCode:1,diagnostic:'unsupported-filter'});
});
it('declares rate descriptors on the actor and timed paths only, with Native format lists',()=>{
 for(const name of ['tile','thumbnail','framestep']){
  const op=videoOperator(name)!;expect(op.role,name).toBe('rate');expect(chainOnlyVideoOperator(name),name).toBe(true);expect(op.refusesCommands,name).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath(name,path),name+path).toBe(false);
  for(const path of ['actor','timed'] as const)expect(supportsVideoPath(name,path),name+path).toBe(true);
 }
 expect(videoOperator('tile')!.formats!({name:'tile',settings:parseTileOptions(null)} as never)).toBe(padNativePixelFormats);
 // vf_thumbnail.c query_formats transcribed: packed_rgb_fmts, then the pixdesc walk (native-endian names).
 expect(thumbnailPixelFormats.join(' ')).toBe('rgb24 bgr24 rgba bgra rgb0 bgr0 abgr argb 0bgr 0rgb yuv420p yuv422p yuv444p yuv410p yuv411p gray yuvj420p yuvj422p yuvj444p gray16le yuv440p yuvj440p yuva420p yuv420p16le yuv422p16le yuv444p16le ya8 yuv420p9le yuv420p10le yuv422p10le yuv444p9le yuv444p10le yuv422p9le gbrp gbrp9le gbrp10le gbrp16le yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva420p16le yuva422p16le yuva444p16le ya16le gbrap gbrap16le yuv420p12le yuv420p14le yuv422p12le yuv422p14le yuv444p12le yuv444p14le gbrp12le gbrp14le yuvj411p yuv440p10le yuv440p12le gbrap12le gbrap10le gray12le gray10le gray9le gray14le yuva422p12le yuva444p12le gbrap14le yuv444p10msble yuv444p12msble gbrp10msble gbrp12msble');
 expect(tilePixelFormats).toEqual(['gray','yuv420p','yuv422p','yuv444p','yuva420p','nv12','rgb24','bgr24','rgba','bgra','gbrp','argb','abgr']);
 expect(()=>videoOperator('tile')!.validate!('nv21',{} as never)).toThrow('tile in pixel format nv21 is not implemented');
 expect(()=>videoOperator('thumbnail')!.validate!('gray16le',{} as never)).toThrow('thumbnail in pixel format gray16le is not implemented');
});
it('computes the output clocks and sheet geometry of config_props',()=>{
 expect(framestepClock(3,{timeBase:tb,frameRate:fr})).toEqual({timeBase:tb,frameRate:{num:10n,den:3n}});
 expect(framestepClock(4,{timeBase:tb,frameRate:{num:30000n,den:1001n}}).frameRate).toEqual({num:7500n,den:1001n});
 expect(framestepClock(2,{timeBase:tb,frameRate:{num:1n,den:0n}}).frameRate).toEqual({num:1n,den:0n});
 expect(thumbnailClock({timeBase:tb,frameRate:fr})).toEqual({timeBase:tb,frameRate:fr});
 const settings=parseTileOptions('3x2:margin=2:padding=1:overlap=2');
 expect(tileClock(settings,{timeBase:tb,frameRate:fr}).frameRate).toEqual({num:5n,den:2n});
 expect(tileGeometry(settings,8,6)).toEqual({width:3*8+2*1+4,height:2*6+1+4});
 expect(failure(()=>tileGeometry(parseTileOptions('300000000x1'),8,6)).message).toBe('Total width 300000000x8 is too much.');
 expect(failure(()=>tileGeometry(parseTileOptions('1x400000000'),8,6)).message).toBe('Total height 400000000x6 is too much.');
});
/** Independent restatement of vf_tile.c for full-resolution layouts (no chroma subsampling): each sheet starts as the first
 * frame's stamp; with margin/padding/first init_padding every byte is the blank colour; overlapped tiles come from the previous
 * sheet; unfilled tiles at the end are blank. Pixels are addressed per byte with the format's bytes per pixel and planes. */
function naiveTile(settings:TileSettings,format:string,width:number,height:number,frames:readonly VideoFrameData[]){
 const W=settings.columns*width+(settings.columns-1)*settings.padding+2*settings.margin,H=settings.rows*height+(settings.rows-1)*settings.padding+2*settings.margin;
 const layout=pixelLayout(format,W,H),color=padColorBytes(format==='gbrp'?'rgb24':format,settings.color),bpp=layout.planes.length===1?layout.planes[0]!.rowBytes/W:1;
 const planeColor=(p:number,byte:number)=>format==='gbrp'?color[0]![[1,2,0][p]!]!:color[p]![byte%bpp]!;
 const sheets:Uint8Array[]=[];let sheet:Uint8Array|null=null,previous:Uint8Array|null=null,current=settings.start,first=true;
 const origin=(index:number)=>[settings.margin+(width+settings.padding)*(index%settings.columns),settings.margin+(height+settings.padding)*Math.floor(index/settings.columns)] as const;
 const put=(target:Uint8Array,index:number,read:(p:number,x:number,y:number,b:number)=>number)=>{const [ox,oy]=origin(index);for(const [p,plane]of layout.planes.entries())for(let y=0;y<height;y++)for(let x=0;x<width;x++)for(let b=0;b<bpp;b++)target[plane.offset+(oy+y)*plane.rowBytes+(ox+x)*bpp+b]=read(p,x,y,b);};
 const blankAll=(target:Uint8Array)=>{for(const [p,plane]of layout.planes.entries())for(let i=0;i<plane.bytes;i++)target[plane.offset+i]=planeColor(p,i);};
 const finish=()=>{for(;current<settings.nbFrames;current++)put(sheet!,current,(p,_x,_y,b)=>planeColor(p,b));current=settings.overlap;previous=current?sheet:null;sheets.push(sheet!);sheet=null;};
 for(const frame of frames){
  if(!sheet){sheet=new Uint8Array(layout.bytes);if(settings.margin||settings.padding||first&&settings.initPadding)blankAll(sheet);first=false;}
  if(previous){const old=previous;for(let i=settings.nbFrames-settings.overlap;i<settings.nbFrames;i++){const [sx,sy]=origin(i);put(sheet,i-(settings.nbFrames-settings.overlap),(p,x,y,b)=>old[layout.planes[p]!.offset+(sy+y)*layout.planes[p]!.rowBytes+(sx+x)*bpp+b]!);}}
  put(sheet,current,(p,x,y,b)=>frame.planes[p]![y*frame.linesizes[p]!+x*bpp+b]!);
  if(++current===settings.nbFrames)finish();
 }
 if(current&&sheet)finish();
 return sheets;
}
it('tiles like an independent restatement on full-resolution layouts, with overlap, init_padding, margins and partial sheets',()=>{
 let checked=0;
 for(const format of ['gray','rgb24','bgra','gbrp','yuv444p'] as const)for(const [width,height]of [[3,2],[2,3]] as const)for(const text of ['2x2','3x1:overlap=1','2x2:margin=1:padding=2:color=0x336699@0.5','2x3:nb_frames=5:init_padding=2:color=yellow','2x2:overlap=9:init_padding=1:padding=1','1x1'])for(const count of [1,4,7]){
  const settings=parseTileOptions(text),geometry=tileGeometry(settings,width,height),released:number[]=[];
  const frames=Array.from({length:count},(_,i)=>({id:i,picture:picture(format,width,height,i+width*7),duration:2n}));
  const converter=createTileConverter<Held>(settings,options(released,{format,...geometry}));
  const {out,status}=drive(converter,frames,i=>BigInt(i*3),99n);
  const expected=naiveTile(settings,format,width,height,frames.map(frame=>frame.picture));
  expect(out.map(output=>Buffer.concat(output.generated!.planes)),`${format} ${text} ${count}`).toEqual(expected.map(sheet=>Buffer.from(sheet)));
  // Each sheet carries the pts and duration of its first new frame; the status is the EOF timestamp.
  let next=settings.start,firstIndex=0;const stamps:bigint[]=[];for(let i=0;i<count;i++){if(i===firstIndex)stamps.push(BigInt(i*3));if(++next===settings.nbFrames){next=settings.overlap;firstIndex=i+1;}}
  expect(out.map(output=>output.pts),`${format} ${text} ${count}`).toEqual(stamps.slice(0,out.length));expect(out.every(output=>output.duration===2n)).toBe(true);
  expect(status).toBe(99n);expect(released.sort((a,b)=>a-b)).toEqual(frames.map(frame=>frame.id));converter.dispose();checked++;
 }
 expect(checked).toBe(5*2*6*3);
});
it('tiles subsampled layouts with the shifted corners and ceil-shifted sizes of ff_copy_rectangle2 and ff_fill_rectangle',()=>{
 // yuv420p 3x3 tiles in a 2x1 sheet with padding 1: chroma tile 1 starts at (3+1)>>1 = 2 and spans ceil(3/2) = 2 columns.
 const settings=parseTileOptions('2x1:padding=1:color=white'),geometry=tileGeometry(settings,3,3),released:number[]=[];
 const frames=[0,1].map(i=>({id:i,picture:picture('yuv420p',3,3,40+i),duration:1n}));
 const [sheet]=drive(createTileConverter<Held>(settings,options(released,{format:'yuv420p',...geometry})),frames,i=>BigInt(i),null).out.map(output=>output.generated!);
 expect(geometry).toEqual({width:7,height:3});
 const white=padColorBytes('yuv420p',[255,255,255,255]),u=sheet!.planes[1]!;
 // Chroma plane: 4 columns, 2 rows. Tile 0 covers columns 0-1, tile 1 columns 2-3: the padding column's chroma is overwritten by tile 1.
 expect([...u]).toEqual([frames[0]!.picture.planes[1]![0],frames[0]!.picture.planes[1]![1],frames[1]!.picture.planes[1]![0],frames[1]!.picture.planes[1]![1],frames[0]!.picture.planes[1]![2],frames[0]!.picture.planes[1]![3],frames[1]!.picture.planes[1]![2],frames[1]!.picture.planes[1]![3]]);
 // Luma keeps the padding column (x = 3) white.
 expect([0,1,2].map(y=>sheet!.planes[0]![y*7+3])).toEqual([white[0]![0],white[0]![0],white[0]![0]]);
});
/** Independent restatement of vf_thumbnail.c: per frame three 256-bin histograms (packed RGB: the three colour bytes; planar:
 * the first three planes), the per-bin mean over the batch, and the first frame with the smallest sum of squared deviations. */
function naiveThumbnail(pictures:readonly VideoFrameData[]){
 const histograms=pictures.map(frame=>{
  const hist=new Array<number>(768).fill(0),layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
  if(['rgb24','bgr24','rgba','bgra','argb','abgr'].includes(frame.pixelFormat)){const bpp=layout.planes[0]!.rowBytes/frame.width,skip=['argb','abgr'].includes(frame.pixelFormat)?1:0;for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++)for(let c=0;c<3;c++)hist[c*256+frame.planes[0]![y*frame.linesizes[0]!+x*bpp+skip+c]!]!++;}
  else for(let p=0;p<Math.min(3,layout.planes.length);p++)for(let y=0;y<layout.planes[p]!.height;y++)for(let x=0;x<layout.planes[p]!.rowBytes;x++)hist[p*256+frame.planes[p]![y*frame.linesizes[p]!+x]!]!++;
  return hist;
 });
 const mean=Array.from({length:768},(_,j)=>histograms.reduce((sum,hist)=>sum+hist[j]!,0)/histograms.length);
 const errors=histograms.map(hist=>hist.reduce((sum,value,j)=>sum+(mean[j]!-value)**2,0));
 return errors.indexOf(Math.min(...errors));
}
it('selects the thumbnail an independent restatement selects, per batch and for the partial batch at EOF',()=>{
 let checked=0;
 for(const format of ['gray','yuv420p','yuva420p','gbrp','rgb24','bgra','argb','abgr'] as const)for(const n of [2,3,5])for(const count of [1,5,11]){
  const released:number[]=[],frames=Array.from({length:count},(_,i)=>({id:i,picture:picture(format,5,3,i*13+n+(i%3?0:7)),duration:1n}));
  expect(thumbnailHistogram(frames[0]!.picture).length).toBe(THUMBNAIL_HIST_SIZE);
  const {out,status}=drive(createThumbnailConverter<Held>(n,options(released)),frames,i=>BigInt(10*i),null);
  const expected:number[]=[];for(let start=0;start<count;start+=n){const batch=frames.slice(start,start+n);expected.push(start+naiveThumbnail(batch.map(frame=>frame.picture)));}
  expect(out.map(output=>output.frame!.id),`${format} ${n} ${count}`).toEqual(expected);expect(out.map(output=>output.pts)).toEqual(expected.map(i=>BigInt(10*i)));
  expect(out.every(output=>output.duration===null)).toBe(true);
  // The status is the last frame's pts when EOF carries none; every frame is released once, the chosen ones after they leave.
  expect(status).toBe(BigInt(10*(count-1)));expect(released.sort((a,b)=>a-b)).toEqual(frames.map(frame=>frame.id));checked++;
 }
 // Ties go to the first frame; only a strictly smaller error wins.
 const same=picture('gray',2,2,1);expect(thumbnailBestFrame([thumbnailHistogram(same),thumbnailHistogram(same),thumbnailHistogram(same)])).toBe(0);
 expect(checked).toBe(8*3*3);
});
it('steps frames like frame_count_out % step and keeps each frame and duration',()=>{
 for(const step of [1,2,3,7])for(const count of [0,1,5,12]){
  const released:number[]=[],frames=Array.from({length:count},(_,i)=>({id:i,picture:picture('gray',2,2,i),duration:BigInt(i+1)}));
  const {out,status}=drive(createFramestepConverter<Held>(step,options(released)),frames,i=>BigInt(i*5),count?77n:null);
  expect(out.map(output=>output.frame!.id)).toEqual(frames.filter((_,i)=>i%step===0).map(frame=>frame.id));
  expect(out.every(output=>output.duration===null)).toBe(true);expect(status).toBe(count?77n:null);expect(released.sort((a,b)=>a-b)).toEqual(frames.map(frame=>frame.id));
 }
});
it('follows the default activate: tile waits for a request after its EOF flush, thumbnail sets the status at once',()=>{
 const port=(frames:{frame:Held;pts:bigint}[],status:{status:number;pts:bigint|null}|null)=>({consume:()=>frames.shift()??null,acknowledge:()=>frames.length?null:status});
 const held=(id:number)=>({id,picture:picture('gray',2,2,id),duration:1n});
 const settings=parseTileOptions('2x1'),tile=createTileConverter<Held>(settings,options([],{format:'gray',...tileGeometry(settings,2,2)}));
 expect(tile.activate(port([{frame:held(0),pts:0n}],null),false).kind).toBe('not-ready');
 expect(tile.activate(port([],null),true).kind).toBe('request');
 const flushed=tile.activate(port([],{status:EOF,pts:5n}),false);expect(flushed.kind).toBe('frame');
 expect(tile.activate(port([],null),false).kind).toBe('not-ready');expect(tile.activate(port([],null),true)).toEqual({kind:'status',status:EOF,pts:5n});
 const thumbnail=createThumbnailConverter<Held>(3,options([]));
 expect(thumbnail.activate(port([{frame:held(0),pts:4n}],null),false).kind).toBe('not-ready');
 expect(thumbnail.activate(port([],{status:EOF,pts:null}),false).kind).toBe('frame');
 expect(thumbnail.activate(port([],null),false)).toEqual({kind:'status',status:EOF,pts:4n});
 // A non-EOF input status ends tile without flushing the partial sheet.
 const failing=createTileConverter<Held>(settings,options([],{format:'gray',...tileGeometry(settings,2,2)}));
 failing.activate(port([{frame:held(1),pts:0n}],null),true);expect(failing.activate(port([],{status:-5,pts:null}),false)).toEqual({kind:'status',status:-5,pts:0n});
 const framestep=createFramestepConverter<Held>(2,options([]));expect(framestep.activate(port([],{status:EOF,pts:3n}),false)).toEqual({kind:'status',status:EOF,pts:3n});
});
it('refuses state beyond the budget and releases held frames on dispose',()=>{
 // Each held frame costs its 16 payload bytes plus the 3080-byte thumb_frame entry: 7000 bytes hold two of them.
 const released:number[]=[],thumbnail=createThumbnailConverter<Held>(10,{...options(released),maxStateBytes:7000});
 const frames=Array.from({length:4},(_,i)=>({id:i,picture:picture('gray',4,4,i),duration:1n}));
 expect(()=>{for(const frame of frames)Array.from(thumbnail.push(frame,0n));}).toThrow('thumbnail buffering');
 thumbnail.dispose();expect(released.sort((a,b)=>a-b)).toEqual([0,1,2]);
 const settings=initTile({columns:8,rows:8,nbFrames:0,margin:0,padding:0,color:[0,0,0,255],overlap:0,initPadding:0});
 expect(failure(()=>createTileConverter<Held>(settings,{...options([],{format:'rgb24',...tileGeometry(settings,16,16)}),maxStateBytes:10000})).diagnostic).toBe('resource-budget');
 expect(failure(()=>createTileConverter<Held>(settings,{...options([],{format:'rgb24',...tileGeometry(settings,16,16)}),maxFrameBytes:1000})).diagnostic).toBe('resource-budget');
});
