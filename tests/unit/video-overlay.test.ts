import {expect,it} from 'vitest';
import {compileMultiInputVideoFilterGraph,createTimedSynchronizationStep,joinOutputPts,joinOutputTimeBase,joinSyncTimeBase,resolveJoinSync,stackJoinSync,synchronizeFrames,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {overlayJoinSync,overlayOperator,parseOverlayOptions} from '../../packages/avfilter/src/video-ops/overlay.js';
import {overlayPosition,overlayVideoFrames,validateOverlay} from '../../packages/avfilter/src/video-overlay.js';
import type {OverlayFormatMode} from '../../packages/avfilter/src/video-overlay.js';
/** A frame with padded strides and a deterministic pattern covering alpha 0, 255 and everything between. */
const frame=(pixelFormat:string,width:number,height:number,seed:number):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%9===0?0:i%9===4?255:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat:layout.pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:7n,timeBase:{num:1n,den:25n}},metadata:{colorRange:seed%2?'pc':'tv'}};
};
const sample=(f:VideoFrameData,plane:number,x:number,y:number,offset=0,step=1)=>f.planes[plane]![y*f.linesizes[plane]!+x*step+offset]!;
/** Independent restatement of vf_overlay's C blend: every output sample is computed from its coordinates. Division by 255
 * rounds to nearest as floor((v+127)/255); straight main alpha is a/(a+b-ab) scaled to 255 and truncated. */
function naive(main:VideoFrameData,overlay:VideoFrameData,mode:OverlayFormatMode,x:number,y:number):Uint8Array{
 const layout=pixelLayout(main.pixelFormat,main.width,main.height),out=new Uint8Array(layout.bytes);
 for(const [p,plane]of layout.planes.entries())for(let row=0;row<plane.height;row++)for(let i=0;i<plane.rowBytes;i++)out[plane.offset+row*plane.rowBytes+i]=main.planes[p]![row*main.linesizes[p]!+i]!;
 const put=(plane:number,px:number,py:number,value:number,offset=0,step=1)=>{out[layout.planes[plane]!.offset+py*layout.planes[plane]!.rowBytes+px*step+offset]=value;};
 const get=(plane:number,px:number,py:number,offset=0,step=1)=>out[layout.planes[plane]!.offset+py*layout.planes[plane]!.rowBytes+px*step+offset]!;
 const div=(v:number)=>Math.floor((v+127)/255),straight=(a:number,b:number)=>Math.floor(255*255*a/(255*(a+b)-a*b));
 const mainAlpha=['yuva420p','rgba','bgra','argb','abgr'].includes(main.pixelFormat);
 if(mode==='rgb'||['rgba','bgra','argb','abgr'].includes(main.pixelFormat)&&mode==='auto'){
  const order=(f:string)=>({rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0],rgb24:[0,1,2,-1],bgr24:[2,1,0,-1]} as Record<string,number[]>)[f]!,m=order(main.pixelFormat),o=order(overlay.pixelFormat),ms=m[3]!<0?3:4;
  for(let oy=0;oy<overlay.height;oy++)for(let ox=0;ox<overlay.width;ox++){const mx=x+ox,my=y+oy;if(mx<0||my<0||mx>=main.width||my>=main.height)continue;
   const sa=sample(overlay,0,ox,oy,o[3]!,4);let alpha=sa;const da=mainAlpha?get(0,mx,my,m[3]!,ms):0;if(mainAlpha&&alpha>0&&alpha<255)alpha=straight(alpha,da);
   for(let c=0;c<3;c++){const d=get(0,mx,my,m[c]!,ms),s=sample(overlay,0,ox,oy,o[c]!,4);put(0,mx,my,alpha===255?s:alpha===0?d:div(d*(255-alpha)+s*alpha),m[c]!,ms);}
   if(mainAlpha)put(0,mx,my,alpha===255?sa:alpha===0?da:da+div((255-da)*sa),m[3]!,ms);
  }
  return out;
 }
 const sub=main.pixelFormat==='yuv444p'?0:1,nv=main.pixelFormat==='nv12'||main.pixelFormat==='nv21';
 const alphaAt=(plane:'overlay'|'main',cx:number,cy:number)=>{
  // the chroma sample's luma neighbours that exist in the overlay picture, with vf_overlay's averaging
  const read=(lx:number,ly:number)=>plane==='overlay'?sample(overlay,3,lx,ly):get(3,lx,ly);
  const ox=cx-(plane==='overlay'?0:x>>sub),oy=cy-(plane==='overlay'?0:y>>sub),lx=plane==='overlay'?cx<<sub:cx<<sub,ly=cy<<sub;
  const right=sub&&ox+1<Math.ceil(overlay.width/2),down=sub&&oy+1<Math.ceil(overlay.height/2);
  if(!sub)return read(lx,ly);
  if(right&&down)return (read(lx,ly)+read(lx+1,ly)+read(lx,ly+1)+read(lx+1,ly+1))>>2;
  return ((down?(read(lx,ly)+read(lx,ly+1))>>1:read(lx,ly))+(right?(read(lx,ly)+read(lx+1,ly))>>1:read(lx,ly)))>>1;
 };
 for(let c=0;c<3;c++){
  const s=c?sub:0,ow=Math.ceil(overlay.width/(1<<s)),oh=Math.ceil(overlay.height/(1<<s)),mw=Math.ceil(main.width/(1<<s)),mh=Math.ceil(main.height/(1<<s)),px=x>>s,py=y>>s;
  const dst=nv&&c?{plane:1,offset:(main.pixelFormat==='nv12')===(c===1)?0:1,step:2}:{plane:c,offset:0,step:1};
  for(let oy=0;oy<oh;oy++)for(let ox=0;ox<ow;ox++){const mx=px+ox,my=py+oy;if(mx<0||my<0||mx>=mw||my>=mh)continue;
   let alpha=c?alphaAt('overlay',ox,oy):sample(overlay,3,ox,oy);
   if(mainAlpha&&alpha>0&&alpha<255)alpha=straight(alpha,c?alphaAt('main',mx,my):get(3,mx,my));
   const d=get(dst.plane,mx,my,dst.offset,dst.step);put(dst.plane,mx,my,div(d*(255-alpha)+sample(overlay,c,ox,oy)*alpha),dst.offset,dst.step);
  }
 }
 if(mainAlpha)for(let oy=0;oy<overlay.height;oy++)for(let ox=0;ox<overlay.width;ox++){const mx=x+ox,my=y+oy;if(mx<0||my<0||mx>=main.width||my>=main.height)continue;
  const sa=sample(overlay,3,ox,oy),da=get(3,mx,my);let alpha=sa;if(alpha>0&&alpha<255)alpha=straight(alpha,da);put(3,mx,my,alpha===255?sa:alpha===0?da:da+div((255-da)*sa));
 }
 return out;
}
it('parses overlay options: defaults, shorthand, constants, framesync child options and Native errors',()=>{
 expect(parseOverlayOptions(null)).toEqual({name:'overlay',x:'0',y:'0',eofAction:'repeat',evalMode:'frame',shortest:false,format:'yuv420',repeatlast:true});expect(Object.isFrozen(parseOverlayOptions(''))).toBe(true);
 expect(parseOverlayOptions('10:W-w:pass:init:1:rgb:0:straight')).toEqual({name:'overlay',x:'10',y:'W-w',eofAction:'pass',evalMode:'init',shortest:true,format:'rgb',repeatlast:false});
 expect(parseOverlayOptions('x=1:y=2:eof_action=endall:format=auto:repeatlast=yes:alpha=auto:ts_sync_mode=default')).toMatchObject({x:'1',y:'2',eofAction:'endall',format:'auto',repeatlast:true});
 expect(parseOverlayOptions('eof_action=1+1:format=6:eval=0').eofAction).toBe('pass');expect(parseOverlayOptions('format=6').format).toBe('rgb');expect(parseOverlayOptions('x=main_w-overlay_w:y=H/2').y).toBe('H/2');
 for(const [options,status,pattern]of [['x=pos',234,/for x/],['y=1+',234,/for y/],['eof_action=foo',234,/eof_action/],['eval=3',222,/'eval' to filter 'overlay': Result too large/],['eval=1/0',222,/Result too large/],['eval=-1',222,/Result too large/],['eval=0/0',234,/Unable to parse "eval"/],['eof_action=-1',222,/'eof_action'.*Result too large/],['ts_sync_mode=2',222,/'ts_sync_mode'.*Result too large/],['format=9',222,/'format'.*Result too large/],['shortest=2',234,/boolean/],['repeatlast=x',234,/repeatlast/],['alpha=9',222,/'alpha'.*Result too large/],['foo=1',8,/Option not found/],['1:2:3:4:5:6:7:8:9',234,/No option name/]] as const)
  expect(()=>parseOverlayOptions(options),options).toThrow(expect.objectContaining({exitCode:status,message:expect.stringMatching(pattern)}));
 for(const [options,pattern]of [['alpha=premultiplied',/premultiplied/],['format=yuv444',/yuva444p/],['format=gbrp',/gbrap/],['format=yuv422',/yuv422/],['format=yuv420p10',/yuv420p10/],['format=yuv444p10',/yuv444p10/],['format=yuv422p10',/yuv422p10/],['x=t',/reading t/],['y=n+1:eval=init',/reading n/],['x=y',/eval=frame/],['y=x*2',/eval=frame/],['x=random(0)',/stateful/],['x=randomi(0,0,6)',/stateful/],['y=1+randomi (3,0,6)',/stateful/],['x=time(0):eval=init',/time/],['enable=1',/timeline/],['ts_sync_mode=nearest',/ts_sync_mode/]] as const)
  expect(()=>parseOverlayOptions(options),options).toThrow(expect.objectContaining({exitCode:1,message:expect.stringMatching(pattern)}));
 // eval=init evaluates once: x may read y and itself, and stateful functions see one fresh state.
 expect(parseOverlayOptions('x=y+ld(0):y=st(0,2):eval=init')).toMatchObject({evalMode:'init'});
 expect(parseOverlayOptions('x=randomi(0,0,6):eval=init')).toMatchObject({evalMode:'init'});
});
it('maps eof_action, shortest and repeatlast to the framesync settings ff_framesync_configure derives',()=>{
 const main=(after:string)=>({sync:2,before:'stop',after}),overlay=(sync:number,after:string)=>({sync,before:'null',after});
 const table:readonly (readonly [string,readonly unknown[]])[]=[
  ['',[main('infinity'),overlay(1,'infinity')]],['eof_action=repeat',[main('infinity'),overlay(1,'infinity')]],['eof_action=endall',[main('stop'),overlay(1,'stop')]],['eof_action=pass',[main('infinity'),overlay(0,'null')]],
  ['shortest=1',[main('stop'),overlay(1,'stop')]],['repeatlast=0',[main('infinity'),overlay(0,'null')]],['repeatlast=0:shortest=1',[main('stop'),overlay(0,'stop')]],['eof_action=pass:shortest=1',[main('stop'),overlay(0,'stop')]],// repeatlast=0 turns eof_action into pass before endall is considered.
  ['eof_action=endall:repeatlast=0',[main('infinity'),overlay(0,'null')]],
 ];
 for(const [options,inputs]of table){const profile=overlayJoinSync(parseOverlayOptions(options));expect(profile.inputs,options).toEqual(inputs);expect(profile.clock).toBe('first');expect(resolveJoinSync(overlayOperator,parseOverlayOptions(options),2)).toEqual(profile);}
 expect(()=>resolveJoinSync(overlayOperator,parseOverlayOptions(null),3)).toThrow('Invalid join synchronization profile');
 expect(resolveJoinSync(videoOperator('hstack')!,{shortest:true},3)).toEqual(stackJoinSync(3,true));
 // The framesync time base joins only sync inputs; the output keeps the main time base and rescales with rounding.
 const bases:Rational[]=[{num:1n,den:25n},{num:1n,den:10n}],repeat=overlayJoinSync(parseOverlayOptions(null)),pass=overlayJoinSync(parseOverlayOptions('repeatlast=0'));
 expect(joinSyncTimeBase(repeat,bases)).toEqual({num:1n,den:50n});expect(joinSyncTimeBase(pass,bases)).toEqual({num:1n,den:25n});expect(joinOutputTimeBase(repeat,bases)).toEqual({num:1n,den:25n});
 expect(joinOutputPts(repeat,15n,{num:1n,den:50n},{num:1n,den:25n})).toBe(8n);expect(joinOutputPts(repeat,-15n,{num:1n,den:50n},{num:1n,den:25n})).toBe(-8n);expect(joinOutputPts(stackJoinSync(2,false),15n,{num:1n,den:50n},{num:1n,den:25n})).toBe(15n);
});
interface Tick {readonly pts:{value:bigint;timeBase:Rational};readonly id:string}
const ticks=(id:string,points:readonly bigint[],timeBase:Rational={num:1n,den:25n})=>({timeBase,frames:{async *[Symbol.asyncIterator](){for(const value of points)yield {pts:{value,timeBase},id:`${id}${value}`} as Tick;}}});
const retain=(tick:Tick)=>({value:tick,bytes:1,release(){}});
async function events(main:readonly bigint[],overlay:readonly bigint[],options:string){
 const result:string[]=[];for await(const event of synchronizeFrames<Tick>([ticks('m',main),ticks('o',overlay)],{sync:overlayJoinSync(parseOverlayOptions(options)),maxPendingFrames:4,maxResidentBytes:8,timestamp:tick=>tick.pts,retain}))result.push(`${event.pts.value}:${event.frames.map(tick=>tick?.id??'-').join(',')}`);return result;
}
it('synchronizes main and overlay like framesync on the stream engine: EXT_NULL before, repeat, pass, endall and main EOF',async()=>{
 expect(await events([0n,1n,2n,3n],[2n,3n],'')).toEqual(['0:m0,-','1:m1,-','2:m2,o2','3:m3,o3']);
 expect(await events([0n,1n,2n,3n],[0n,1n],'')).toEqual(['0:m0,o0','1:m1,o1','2:m2,o1','3:m3,o1']);
 expect(await events([0n,1n,2n,3n],[0n,1n],'eof_action=pass')).toEqual(['0:m0,o0','1:m1,o1','2:m2,-','3:m3,-']);
 expect(await events([0n,1n,2n,3n],[0n,1n],'eof_action=endall')).toEqual(['0:m0,o0','1:m1,o1']);
 // main ends first: the last main frame repeats at each later overlay frame until the overlay ends (main EXT_INFINITY).
 expect(await events([0n,1n],[0n,1n,2n,3n],'')).toEqual(['0:m0,o0','1:m1,o1','2:m1,o2','3:m1,o3']);
 expect(await events([0n,1n],[0n,1n,2n,3n],'shortest=1')).toEqual(['0:m0,o0','1:m1,o1']);
 // repeatlast=0 takes the overlay out of the sync level: main EOF ends the output at once.
 expect(await events([0n,1n],[0n,1n,2n,3n],'repeatlast=0')).toEqual(['0:m0,o0','1:m1,o1']);
 expect(await events([0n,2n],[],'')).toEqual(['0:m0,-','2:m2,-']);expect(await events([],[0n,1n],'')).toEqual([]);
});
it('runs the same framesync decisions on the incremental actor step, including EXT_NULL values and the EOF status pts',()=>{
 const run=(options:string,main:readonly (bigint|'eof')[],overlay:readonly (bigint|'eof')[])=>{
  const queues=[[...main],[...overlay]],step=createTimedSynchronizationStep<Tick>([{num:1n,den:25n},{num:1n,den:25n}],{shortest:false,sync:overlayJoinSync(parseOverlayOptions(options)),maxResidentBytes:8,maxSteps:100,timestamp:tick=>tick.pts,retain}),out:string[]=[];
  for(let guard=0;guard<50;guard++){const result=step.poll(pad=>{const next=queues[pad]!.shift();if(next===undefined)return undefined;return next==='eof'?{kind:'end',status:'eof',pts:null}:{kind:'frame',value:{pts:{value:next,timeBase:{num:1n,den:25n}},id:`${pad?'o':'m'}${next}`}};});
   if(result.kind==='frame')out.push(`${result.pts.value}:${result.values.map(value=>value?.id??'-').join(',')}`);else if(result.kind==='end'){out.push('end');break;}else break;}
  step.dispose();return out;
 };
 expect(run('',[0n,1n,2n,'eof'],[1n,'eof'])).toEqual(['0:m0,-','1:m1,o1','2:m2,o1','end']);
 expect(run('eof_action=pass',[0n,1n,2n,'eof'],[0n,'eof'])).toEqual(['0:m0,o0','1:m1,-','2:m2,-','end']);
 expect(run('repeatlast=0',[0n,'eof'],[0n,1n,2n,'eof'])).toEqual(['0:m0,o0','end']);
 expect(run('',[0n,'eof'],[0n,1n,2n,'eof'])).toEqual(['0:m0,o0','1:m0,o1','2:m0,o2','end']);
});
it('blends like an independent restatement of the C kernels for every implemented main format, mode and placement',()=>{
 let checked=0;
 const configurations:readonly (readonly [string,string,OverlayFormatMode])[]=[['yuv420p','yuva420p','yuv420'],['yuva420p','yuva420p','yuv420'],['nv12','yuva420p','yuv420'],['nv21','yuva420p','yuv420'],['rgba','rgba','rgb'],['bgra','argb','rgb'],['argb','abgr','rgb'],['abgr','bgra','rgb'],['rgb24','rgba','rgb'],['bgr24','argb','rgb'],['rgba','abgr','auto'],['yuva420p','yuva420p','auto']];
 for(const [mainFormat,overlayFormat,mode]of configurations)for(const [mw,mh,ow,oh]of [[8,6,3,3],[10,8,5,4],[6,6,7,5],[9,7,4,3]] as const)for(const [x,y]of [[0,0],[2,2],[-2,-1],[3,1],[-6,-4],[mw-1,mh-1],[mw,0]] as const){
  const main=frame(mainFormat,mw,mh,mw*7+x),overlay=frame(overlayFormat,ow,oh,oh*5+y+3),settings={x:String(x),y:String(y),format:mode},label=`${mainFormat}/${overlayFormat}/${mode}/${mw}x${mh}/${ow}x${oh}/${x}:${y}`;
  try{validateOverlay(settings,{format:mainFormat,width:mw,height:mh},{format:overlayFormat,width:ow,height:oh});}catch(error){expect((error as Error).message,label).toMatch(/alpha padding/);expect(mainFormat,label).toBe('yuva420p');expect(mw%2||mh%2,label).toBeTruthy();continue;}
  const position=overlayPosition(settings,{format:mainFormat,width:mw,height:mh},{format:overlayFormat,width:ow,height:oh}),out=overlayVideoFrames(main,overlay,settings,{maxFrameBytes:1<<16});
  expect(Buffer.concat(out.planes),label).toEqual(Buffer.from(naive(main,overlay,mode,position.x,position.y)));expect(out.pts).toEqual(main.pts);expect(out.metadata).toEqual(main.metadata);expect(out.pixelFormat).toBe(main.pixelFormat);checked++;
 }
 expect(checked).toBeGreaterThan(300);
 // An absent overlay (EXT_NULL) passes main through as an owned tight copy.
 const main=frame('yuv420p',5,3,1),copy=overlayVideoFrames(main,null,{x:'0',y:'0',format:'yuv420'},{maxFrameBytes:1<<16});expect(copy.linesizes).toEqual([5,3,3]);expect(copy.planes[0]).not.toBe(main.planes[0]);
 expect(()=>overlayVideoFrames(main,null,{x:'0',y:'0',format:'yuv420'},{maxFrameBytes:10})).toThrow('frame budget');
});
it('evaluates positions at configuration like config_input_overlay and refuses unreproducible ones',()=>{
 const main={format:'yuv420p',width:20,height:10},overlay={format:'yuva420p',width:5,height:3};
 expect(overlayPosition({x:'W-w',y:'H-h'},main,overlay)).toEqual({x:14,y:6});expect(overlayPosition({x:'3',y:'3'},main,overlay)).toEqual({x:2,y:2});
 expect(overlayPosition({x:'3',y:'3'},{...main,format:'rgb24'},overlay)).toEqual({x:3,y:3});expect(overlayPosition({x:'-3.7',y:'-0.5'},main,overlay)).toEqual({x:-4,y:0});
 // x reads the raw y (9), not its normalized value.
 expect(overlayPosition({x:'y+1',y:'hsub*vsub+w'},main,overlay)).toEqual({x:10,y:8});expect(overlayPosition({x:'x',y:'0/0'},main,overlay)).toEqual({x:2147483647,y:2147483647});
 expect(overlayPosition({x:'overlay_w*main_h',y:'overlay_h+main_w'},main,{...overlay,format:'rgba'})).toEqual({x:50,y:22});
 expect(()=>overlayPosition({x:'1e12',y:'0'},main,overlay)).toThrow('int range');
 expect(()=>validateOverlay({x:'8',y:'0',format:'yuv420'},{format:'yuva420p',width:9,height:7},{format:'yuva420p',width:4,height:4})).toThrow('alpha padding');
 expect(()=>validateOverlay({x:'6',y:'4',format:'yuv420'},{format:'yuva420p',width:9,height:7},{format:'yuva420p',width:4,height:4})).not.toThrow();
 expect(()=>validateOverlay({x:'8',y:'0',format:'yuv420'},{format:'yuv420p',width:9,height:7},{format:'yuva420p',width:4,height:4})).not.toThrow();
 expect(()=>validateOverlay({x:'0',y:'0',format:'yuv420'},{format:'rgba',width:9,height:7},{format:'yuva420p',width:4,height:4})).toThrow('not in the yuv420 list');
 // format=auto on 4:4:4 sources negotiates yuva444p, which has no frame storage: refused at plan time.
 expect(()=>compileMultiInputVideoFilterGraph('[0:v][1:v]overlay=format=auto[out]').plan([{format:'yuv444p',width:9,height:7},{format:'yuv444p',width:4,height:4}],[null])).toThrow('negotiates yuva444p, which is not implemented');
});
it('registers overlay as a join on the graph, stream, actor and timed paths with per-pad formats and refused commands',()=>{
 const op=videoOperator('overlay')!;expect(op).toBe(overlayOperator);expect(op.role).toBe('join');expect(op.paths).toEqual(['graph','stream','actor','timed']);expect(op.refusesCommands).toBe(true);
 const step=parseOverlayOptions(null);expect(op.formats!(step)).toEqual(['yuv420p','yuvj420p','yuva420p','nv12','nv21']);expect(op.inputFormats!(step,1)).toEqual(['yuva420p']);expect(op.inputFormats!(step,0)).toBeUndefined();
 expect(op.inputFormats!(parseOverlayOptions('format=auto'),1)).toBeUndefined();expect(op.inputFormats!(parseOverlayOptions('format=rgb'),1)).toEqual(['argb','rgba','abgr','bgra']);
 const plan=compileMultiInputVideoFilterGraph('[0:v][1:v]overlay=1:1[out]').plan([{format:'yuv420p',width:8,height:6},{format:'rgb24',width:3,height:3}],[null]);
 expect(plan.negotiated.nodes.find(node=>node.name==='overlay')).toMatchObject({inputs:[{format:'yuv420p',width:8,height:6},{format:'yuva420p',width:3,height:3}],outputs:[{format:'yuv420p',width:8,height:6}]});
});
