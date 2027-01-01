import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {checkXstackLayout,padColorBytes,padNativePixelFormats,parseXstackOptions,supportsVideoPath,videoOperator,xstackLayout,xstackPixelFormats,xstackVideoFrames,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {XstackSettings} from '@edge-ffmpeg/avfilter';
const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('no failure');};
const noise=(length:number,seed:number)=>Uint8Array.from({length},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
const picture=(format:string,width:number,height:number,seed:number,pts=0n):VideoFrameData=>{const layout=pixelLayout(format,width,height),data=noise(layout.bytes,seed);return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{}};};
it('parses xstack options and init like vf_stack.c with Native statuses',()=>{
 expect(parseXstackOptions(null)).toEqual({inputs:2,layout:null,grid:{columns:2,rows:1},shortest:false,fill:null});
 expect(parseXstackOptions('grid=3x2:shortest=1')).toEqual({inputs:6,layout:null,grid:{columns:3,rows:2},shortest:true,fill:null});
 expect(parseXstackOptions('3:0_0|w0_0|0_h0:none:yes:fill=red@0.5')).toEqual({inputs:3,layout:'0_0|w0_0|0_h0',grid:null,shortest:true,fill:[255,0,0,127]});
 // An invalid colour only disables fill (av_parse_color fails inside init); 'none' disables it explicitly.
 expect(parseXstackOptions('layout=0_0|w0_0:fill=nope').fill).toBeNull();expect(parseXstackOptions('layout=0_0|w0_0:fill=none').fill).toBeNull();
 expect(parseXstackOptions('shortest=TRUE').shortest).toBe(true);expect(parseXstackOptions('shortest=').shortest).toBe(false);
 expect(failure(()=>parseXstackOptions('inputs=3'))).toEqual({message:'No layout or grid specified.',exitCode:234,diagnostic:'invalid-arguments'});
 expect(failure(()=>parseXstackOptions('layout=0_0|w0_0:grid=2x1')).message).toBe('Both layout and grid were specified. Only one is allowed.');
 expect(failure(()=>parseXstackOptions('shortest=auto')).exitCode).toBe(234);expect(failure(()=>parseXstackOptions('shortest=2')).exitCode).toBe(234);
 expect(failure(()=>parseXstackOptions('inputs=1')).exitCode).toBe(222);expect(failure(()=>parseXstackOptions('foo=1')).exitCode).toBe(8);
 expect(failure(()=>parseXstackOptions('enable=1')).exitCode).toBe(176);
 for(const [args,message]of [['grid=1x1','xstack grids of one input are not implemented'],['grid=8x5','xstack grids of more than 32 inputs are not implemented'],['inputs=33:layout=0_0','xstack with more than 32 inputs is not implemented'],['layout=0_0|w0_0:fill=random','xstack fill=random (a random colour) is not implemented']] as const)
  expect(failure(()=>parseXstackOptions(args)),args).toEqual({message,exitCode:1,diagnostic:'unsupported-filter'});
});
it('declares a join on the graph, stream, actor and timed paths with the Native format queries',()=>{
 const op=videoOperator('xstack')!;expect(op.role).toBe('join');
 for(const path of ['graph','stream','actor','timed'] as const)expect(supportsVideoPath('xstack',path)).toBe(true);expect(supportsVideoPath('xstack','linear')).toBe(false);
 expect(op.formats!({name:'xstack',shortest:false,settings:parseXstackOptions('layout=0_0|w0_0:fill=red')} as never)).toBe(padNativePixelFormats);
 expect(op.formats!({name:'xstack',shortest:false,settings:parseXstackOptions(null)} as never)).toBe(xstackPixelFormats);
 expect(xstackPixelFormats).not.toContain('pal8');expect(xstackPixelFormats).not.toContain('monow');expect(xstackPixelFormats).toContain('nv21');expect(xstackPixelFormats).toContain('yuyv422');
});
/** Independent restatement of the xstack layout arithmetic: x and y sums per item (the y sum adds widths for w terms), the plane
 * offsets as rounded-up chroma positions, and the output as the largest extent. */
function naiveLayout(layout:string,sizes:readonly (readonly [number,number])[],hsub:number,vsub:number){
 const items=layout.split('|').filter(Boolean).slice(0,sizes.length).map(entry=>entry.split('_').filter(Boolean).slice(0,2).map(part=>part.split('+').filter(Boolean).reduce((sum,term)=>sum+(term[0]==='w'?sizes[Number(term.slice(1))]![0]:term[0]==='h'?sizes[Number(term.slice(1))]![1]:Number(term)),0)));
 const width=Math.max(...items.map(([x],i)=>x!+sizes[i]![0])),height=Math.max(...items.map(([,y],i)=>y!+sizes[i]![1]));
 return {width,height,luma:items.map(([x,y])=>[x,y]),chroma:items.map(([x,y])=>[Math.ceil(x!/2**hsub),Math.ceil(y!/2**vsub)])};
}
it('computes layout offsets like an independent restatement, with grid rows and row checks',()=>{
 const sizes=[[6,4],[4,4],[6,2]] as const;
 for(const layout of ['0_0|w0_0|0_h0','0_0|w0+1_0|w1_h0+3','||0_0||w0_0_99|0_h1+h0','5_3|0_0|w0+w1_w1']){
  const settings=parseXstackOptions(`inputs=3:layout=${layout}:fill=black`);
  for(const [format,hsub,vsub]of [['yuv420p',1,1],['yuv422p',1,0],['gray',0,0]] as const){
   const actual=xstackLayout(settings,sizes.map(([width,height])=>({format,width,height}))),expected=naiveLayout(layout,sizes,hsub,vsub);
   expect([actual.width,actual.height],layout).toEqual([expected.width,expected.height]);
   expect(actual.items.map(item=>[item.x[0],item.y[0]]),layout).toEqual(expected.luma);
   if(format!=='gray')expect(actual.items.map(item=>[item.x[1],item.y[1]]),layout).toEqual(expected.chroma);
  }
 }
 const grid=xstackLayout(parseXstackOptions('grid=2x2'),[[3,2],[5,2],[4,3],[4,3]].map(([width,height])=>({format:'rgb24',width:width!,height:height!})));
 expect([grid.width,grid.height]).toEqual([8,5]);expect(grid.items.map(item=>[item.x[0],item.y[0]])).toEqual([[0,0],[9,0],[0,2],[12,2]]);
 expect(failure(()=>xstackLayout(parseXstackOptions('grid=2x1'),[{format:'gray',width:4,height:2},{format:'gray',width:4,height:3}])).message).toBe("Input 1 height 3 does not match current row's height 2.");
 expect(failure(()=>xstackLayout(parseXstackOptions('grid=1x2'),[{format:'gray',width:4,height:2},{format:'gray',width:5,height:3}])).message).toBe('Row 1 width 5 does not match previous row width 4.');
 for(const [layout,reason]of [['0_0','layout has no item for input 1'],['0_0|w0','layout item 1 has no y position'],['0_0|w1_0',"layout term 'w1' of input 1 names itself"],['0_0|w2_0',"layout term 'w2' of input 1 names no other input"],['0_0|x_0',"layout term 'x' is not w<n>, h<n> or an integer"],['0_0|-3_0',"layout term '-3' is negative"]] as const)
  expect(failure(()=>xstackLayout(parseXstackOptions(`layout=${layout}`),[{format:'gray',width:4,height:2},{format:'gray',width:4,height:2}])),layout).toEqual({message:`Failed to configure output pad on xstack: ${reason}`,exitCode:234,diagnostic:'invalid-arguments'});
});
it('refuses overlapping items and, without fill, uncovered output bytes',()=>{
 const shapes=[{format:'yuv420p',width:7,height:4},{format:'yuv420p',width:7,height:4}];
 const check=(settings:XstackSettings)=>()=>checkXstackLayout(settings,xstackLayout(settings,shapes));
 expect(check(parseXstackOptions('layout=0_0|w0_0'))).not.toThrow();
 expect(check(parseXstackOptions('layout=0_0|3_0:fill=red'))).toThrow('xstack layouts whose inputs overlap are not implemented');
 expect(check(parseXstackOptions('layout=0_0|8_0'))).toThrow('xstack layouts that leave output pixels uncovered are implemented only with fill');
 expect(check(parseXstackOptions('layout=0_0|8_0:fill=blue'))).not.toThrow();
 // Three odd-width inputs side by side share chroma column 7 (ceil(7/2) + 4 = ceil(14/2) + 0).
 expect(()=>{const settings=parseXstackOptions('inputs=3:layout=0_0|w0_0|w0+w1_0');checkXstackLayout(settings,xstackLayout(settings,[...shapes,shapes[0]!]));}).toThrow('overlap');
});
/** Independent restatement of process_frame: a fill-coloured (or zero) canvas, then each input copied at its byte offsets per plane. */
function naiveStack(settings:XstackSettings,frames:readonly VideoFrameData[]){
 const layout=xstackLayout(settings,frames.map(frame=>({format:frame.pixelFormat,width:frame.width,height:frame.height}))),output=pixelLayout(layout.format,layout.width,layout.height);
 const planes=output.planes.map((plane,p)=>{const color=settings.fill?padColorBytes(layout.format,settings.fill)[p]!:[0];return Array.from({length:plane.bytes},(_,i)=>color[i%color.length]!);});
 for(const [i,frame]of frames.entries()){const item=layout.items[i]!;for(const [p,plane]of output.planes.entries())for(let y=0;y<item.height[p]!;y++)for(let x=0;x<item.linesize[p]!;x++){const tx=item.x[p]!+x,ty=item.y[p]!+y;if(tx<plane.rowBytes&&ty<plane.height)planes[p]![ty*plane.rowBytes+tx]=frame.planes[p]![y*frame.linesizes[p]!+x]!;}}
 return planes.map(bytes=>Uint8Array.from(bytes));
}
it('stacks frames like an independent restatement, with fill and the first input pts',()=>{
 let checked=0;
 for(const format of ['gray','yuv420p','yuv444p','yuva420p','rgb24','bgra'] as const)for(const text of ['inputs=3:layout=0_0|w0_0|0_h0:fill=0x204060','inputs=3:layout=0_0|w0+2_0|0_h0+1:fill=white@0.5','grid=3x1','inputs=3:layout=0_0|w0_0|w0+w1_0']){
  const settings=parseXstackOptions(text),frames=[picture(format,4,2,1,7n),picture(format,4,2,2,7n),picture(format,4,2,3,7n)];
  const actual=xstackVideoFrames(frames,settings,{maxFrameBytes:1<<20});
  expect(actual.planes.map(plane=>Uint8Array.from(plane)),`${format} ${text}`).toEqual(naiveStack(settings,frames));expect(actual.pts).toEqual({value:7n,timeBase:{num:1n,den:25n}});checked++;
 }
 expect(checked).toBe(6*4);
 expect(()=>xstackVideoFrames([picture('gray',4,2,1,0n),picture('gray',4,2,2,1n)],parseXstackOptions(null),{maxFrameBytes:1<<20})).toThrow('synchronized timestamps');
 expect(()=>xstackVideoFrames([picture('gray',4,2,1),picture('gray',4,2,2)],parseXstackOptions(null),{maxFrameBytes:8})).toThrow('frame budget');
});
