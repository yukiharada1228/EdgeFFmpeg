import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator,withVideoFilterFiles,videoFilterFile,videoFilterInputFiles,filterTopologyTokens,VideoFilterFileRefusal} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {lut3dOperator,haldclutOperator,lut3dPixelFormats,lut3dExecutableFormats,lut3dVideoFrame,parseLut3dOptions,parseHaldclutOptions,haldclutLevel,loadHaldClut,createHaldclutInstance} from '../../packages/avfilter/src/video-ops/lut3d.js';
import {lut1dOperator,lut1dVideoFrame,parseLut1dOptions} from '../../packages/avfilter/src/video-ops/lut1d.js';
import {Lut3dTable,Lut1dTable,avScan,strtolBase0,identityLut3d,identityLut1d,parseLut3dFile,parseLut1dFile} from '../../packages/avfilter/src/video-ops/lut-file.js';
import {darwinCosf} from '../../packages/avfilter/src/showspectrum-libm.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
import {commandFilterFiles} from '../../packages/avformat/src/filter-files.js';
import {cubeLut,datLut,lut3dl,m3dLut,cspLut,cube1dLut,csp1dLut,lutRandom} from '../helpers/lut-files.js';
const encoder=new TextEncoder(),bytes=(text:string)=>encoder.encode(text),f=Math.fround;
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);let s=seed*31+index;for(let i=0;i<data.length;i++){s=(Math.imul(s,1664525)+1013904223)>>>0;data[i]=i%11===0?0:i%11===5?255:s>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{keep:'1'}};
};
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Reads (r,g,b,alpha?) of every pixel and writes a tight frame from per-pixel results: the naive restatements' frame walk. */
function naiveFrame(input:VideoFrameData,pixel:(r:number,g:number,b:number)=>readonly [number,number,number]):number[][]{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=layout.planes.map(plane=>new Uint8Array(plane.bytes));
 for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
  if(input.pixelFormat==='gbrp'){
   const g=input.planes[0]![y*input.linesizes[0]!+x]!,b=input.planes[1]![y*input.linesizes[1]!+x]!,r=input.planes[2]![y*input.linesizes[2]!+x]!,[nr,ng,nb]=pixel(r,g,b);
   out[0]![y*input.width+x]=ng;out[1]![y*input.width+x]=nb;out[2]![y*input.width+x]=nr;continue;
  }
  const [ro,go,bo,ao]=maps[input.pixelFormat]!,step=ao<0?3:4,base=y*input.linesizes[0]!+x*step,o=y*input.width*step+x*step,src=input.planes[0]!,[nr,ng,nb]=pixel(src[base+ro]!,src[base+go]!,src[base+bo]!);
  out[0]![o+ro]=nr;out[0]![o+go]=ng;out[0]![o+bo]=nb;if(ao>=0)out[0]![o+ao]=src[base+ao]!;
 }
 return out.map(plane=>[...plane]);
}
/** fcvtzs then av_clip_uint8, written out: NaN 0, otherwise truncation clamped to 0..255. */
const toByte=(v:number)=>Number.isNaN(v)?0:Math.max(0,Math.min(255,Math.trunc(v)));
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24);
/** Independent restatement of vf_lut3d.c's eight-bit interp_* kernels from the C text: corners named cXYZ, every a + b*c that
 * the reference build contracts written as one BigInt-exact fused multiply-add. */
function naiveLut3d(table:Lut3dTable,mode:string){
 const n=table.size,lut=table.lut,max=f(n-1),at=(r:number,g:number,b:number)=>{const i=3*(r*n*n+g*n+b);return [lut[i]!,lut[i+1]!,lut[i+2]!];};
 return (r8:number,g8:number,b8:number):readonly [number,number,number]=>{
  let s=[f(r8*f(1/255)),f(g8*f(1/255)),f(b8*f(1/255))];
  const pre=table.prelut;
  if(pre)s=s.map((v,c)=>{const x=Math.min(Math.max(f(f(v-pre.min[c]!)*pre.scale[c]!),0),pre.size-1),p=Math.trunc(x),q=Math.min(p+1,pre.size-1),a=pre.lut[c]![p]!,b=pre.lut[c]![q]!;return fma(f(b-a),f(x-p),a);});
  const clipped=s.map((v,c)=>{const scaled=f(v*f(table.scale[c]!*max));return scaled>max?max:scaled>0?scaled:0;});
  const [R,G,B]=clipped as [number,number,number];
  if(mode==='nearest'){const v=at(Math.trunc(R+0.5),Math.trunc(G+0.5),Math.trunc(B+0.5));return [toByte(f(v[0]!*255)),toByte(f(v[1]!*255)),toByte(f(v[2]!*255))];}
  const p=[Math.trunc(R),Math.trunc(G),Math.trunc(B)],q=p.map(v=>Math.min(v+1,n-1)),d=[f(R-p[0]!),f(G-p[1]!),f(B-p[2]!)] as [number,number,number];
  const c=(x:number,y:number,z:number)=>at(x?q[0]!:p[0]!,y?q[1]!:p[1]!,z?q[2]!:p[2]!);
  const c000=c(0,0,0),c001=c(0,0,1),c010=c(0,1,0),c011=c(0,1,1),c100=c(1,0,0),c101=c(1,0,1),c110=c(1,1,0),c111=c(1,1,1),[dr,dg,db]=d;
  const lerp=(a:number,b:number,t:number)=>fma(f(b-a),t,a);
  const result=[0,1,2].map(k=>{
   if(mode==='trilinear'){const c00=lerp(c000[k]!,c100[k]!,dr),c10=lerp(c010[k]!,c110[k]!,dr),c01=lerp(c001[k]!,c101[k]!,dr),c11=lerp(c011[k]!,c111[k]!,dr);return lerp(lerp(c00,c10,dg),lerp(c01,c11,dg),db);}
   if(mode==='tetrahedral'){
    const sum4=(w:readonly number[],v:readonly number[])=>fma(w[3]!,v[3]!,fma(w[2]!,v[2]!,fma(w[0]!,v[0]!,f(w[1]!*v[1]!))));
    if(dr>dg){if(dg>db)return sum4([f(1-dr),f(dr-dg),f(dg-db),db],[c000[k]!,c100[k]!,c110[k]!,c111[k]!]);if(dr>db)return sum4([f(1-dr),f(dr-db),f(db-dg),dg],[c000[k]!,c100[k]!,c101[k]!,c111[k]!]);return sum4([f(1-db),f(db-dr),f(dr-dg),dg],[c000[k]!,c001[k]!,c101[k]!,c111[k]!]);}
    if(db>dg)return sum4([f(1-db),f(db-dg),f(dg-dr),dr],[c000[k]!,c001[k]!,c011[k]!,c111[k]!]);if(db>dr)return sum4([f(1-dg),f(dg-db),f(db-dr),dr],[c000[k]!,c010[k]!,c011[k]!,c111[k]!]);return sum4([f(1-dg),f(dg-dr),f(dr-db),db],[c000[k]!,c010[k]!,c110[k]!,c111[k]!]);
   }
   // c000 + t1*u + t2*v + t3*w + e*x*y, then for prism one more e'*x'*y'.
   const chain=(o:number,terms:readonly (readonly [number,number])[],products:readonly (readonly [number,number,number])[])=>{let t=o;for(const [a,u]of terms)t=fma(a,u,t);for(const [e,x,y]of products)t=fma(f(e*x),y,t);return t;};
   const E=(a:number,b:number,cc:number,o:number)=>f(f(f(a-b)-cc)+o);
   if(mode==='pyramid'){
    if(dg>dr&&db>dr)return chain(c000[k]!,[[f(c111[k]!-c011[k]!),dr],[f(c010[k]!-c000[k]!),dg],[f(c001[k]!-c000[k]!),db]],[[E(c011[k]!,c001[k]!,c010[k]!,c000[k]!),dg,db]]);
    if(dr>dg&&db>dg)return chain(c000[k]!,[[f(c100[k]!-c000[k]!),dr],[f(c111[k]!-c101[k]!),dg],[f(c001[k]!-c000[k]!),db]],[[E(c101[k]!,c001[k]!,c100[k]!,c000[k]!),dr,db]]);
    return chain(c000[k]!,[[f(c100[k]!-c000[k]!),dr],[f(c010[k]!-c000[k]!),dg],[f(c111[k]!-c110[k]!),db]],[[E(c110[k]!,c100[k]!,c010[k]!,c000[k]!),dr,dg]]);
   }
   if(db>dr)return chain(c000[k]!,[[f(c001[k]!-c000[k]!),db],[f(c101[k]!-c001[k]!),dr],[f(c010[k]!-c000[k]!),dg]],[[E(c000[k]!,c010[k]!,c001[k]!,c011[k]!),db,dg],[E(c001[k]!,c011[k]!,c101[k]!,c111[k]!),dr,dg]]);
   return chain(c000[k]!,[[f(c101[k]!-c100[k]!),db],[f(c100[k]!-c000[k]!),dr],[f(c010[k]!-c000[k]!),dg]],[[E(c100[k]!,c110[k]!,c101[k]!,c111[k]!),db,dg],[E(c000[k]!,c010[k]!,c100[k]!,c110[k]!),dr,dg]]);
  });
  return [toByte(f(result[0]!*255)),toByte(f(result[1]!*255)),toByte(f(result[2]!*255))];
 };
}
/** Independent restatement of the eight-bit interp_1d_* kernels. */
function naiveLut1d(table:Lut1dTable,mode:string){
 const n=table.size;
 const one=(lut:Float32Array,s:number)=>{
  const p=Math.trunc(s),q=Math.min(p+1,n-1),y0=lut[Math.max(p-1,0)]!,y1=lut[p]!,y2=lut[q]!,y3=lut[Math.min(q+1,n-1)]!,t=f(s-p);
  if(mode==='nearest')return lut[Math.trunc(s+0.5)]!;
  if(mode==='linear')return fma(f(y2-y1),t,y1);
  if(mode==='cosine')return fma(f(y2-y1),f(f(1-darwinCosf(f(t*Math.PI)))*0.5),y1);
  if(mode==='cubic'){const a0=f(f(f(y3-y2)-y0)+y1),a1=f(f(y0-y1)-a0),a2=f(y2-y0),mu2=f(t*t);return f(fma(a2,t,fma(f(a0*t),mu2,f(a1*mu2)))+y1);}
  const c1=f(f(y2-y0)*0.5),c2=fma(y3,-0.5,fma(y2,2,fma(y1,-2.5,y0))),c3=fma(f(y3-y0),0.5,f(f(y1-y2)*1.5));
  return fma(fma(fma(c3,t,c2),t,c1),t,y1);
 };
 const scales=table.scale.map(v=>f(f(v/255)*(n-1)));
 return (r:number,g:number,b:number):readonly [number,number,number]=>[r,g,b].map((v,c)=>toByte(f(one(table.lut[c]!,f(v*scales[c]!))*255))) as unknown as readonly [number,number,number];
}
const tables3d=()=>[identityLut3d(32),parseLut3dFile('/a.cube',bytes(cubeLut(5,3))),parseLut3dFile('/b.CUBE',bytes(cubeLut(9,4,{min:'-0.1 0 0.05',max:'1.2 1 0.9'}))),parseLut3dFile('/c.dat',bytes(datLut(4,5))),parseLut3dFile('/d.3dl',bytes(lut3dl(6))),parseLut3dFile('/e.m3d',bytes(m3dLut(7))),parseLut3dFile('/f.csp',bytes(cspLut(6,8,true))),parseLut3dFile('/g.csp',bytes(cspLut(4,9,false)))];
it('runs the eight-bit 3D interpolation kernels like an independent restatement on every executable layout',()=>{
 let checked=0;
 for(const table of tables3d())for(const mode of ['nearest','trilinear','tetrahedral','pyramid','prism'] as const)for(const pixelFormat of lut3dExecutableFormats){
  const input=frame(pixelFormat,9,5,table.size+mode.length),actual=lut3dVideoFrame(input,table,mode,{maxFrameBytes:1<<20});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata).toEqual({keep:'1'});
  expect(actual.planes.map(plane=>[...plane]),`${table.size}/${mode}/${pixelFormat}`).toEqual(naiveFrame(input,naiveLut3d(table,mode)));checked++;
 }
 expect(checked).toBe(8*5*7);
});
it('runs the eight-bit 1D interpolation kernels like an independent restatement on every executable layout',()=>{
 let checked=0;
 const tables=[identityLut1d(32),parseLut1dFile('/a.cube',bytes(cube1dLut(9,3))),parseLut1dFile('/b.cube',bytes(cube1dLut(300,4,'-0.05 1.1'))),parseLut1dFile('/c.1dlut',bytes(cube1dLut(2,5))),parseLut1dFile('/d.csp',bytes(csp1dLut(20,6)))];
 for(const table of tables)for(const mode of ['nearest','linear','cosine','cubic','spline'] as const)for(const pixelFormat of lut3dExecutableFormats){
  const input=frame(pixelFormat,8,4,table.size),actual=lut1dVideoFrame(input,table,mode,{maxFrameBytes:1<<20});
  expect(actual.planes.map(plane=>[...plane]),`${table.size}/${mode}/${pixelFormat}`).toEqual(naiveFrame(input,naiveLut1d(table,mode)));checked++;
 }
 expect(checked).toBe(5*5*7);
});
it('scans LUT text like av_sscanf and strtol: musl float rules, correct binary32 rounding, C line buffers',()=>{
 const scan=(text:string,count=3)=>avScan(bytes(text),'f',count);
 expect(scan('0.5 0.25 1')).toEqual({matches:3,values:[0.5,0.25,1]});expect(scan('  \t1.0\t2e-1  3.')).toEqual({matches:3,values:[1,f(0.2),3]});
 expect(scan('')).toEqual({matches:-1,values:[]});expect(scan('  \n')).toEqual({matches:-1,values:[]});expect(scan('1 2')).toEqual({matches:2,values:[1,2]});
 // An exponent marker without digits, a lone sign or point, and partial inf/nan words are match failures (pok = 0).
 for(const text of ['1e 0 0','1e+ 0 0','. 0 0','- 0 0','infin 0 0','nan(x-) 0 0','0x 0 0'])expect(scan(text).matches,text).toBe(0);
 expect(scan('inf -INFINITY nan').values.map(String)).toEqual(['Infinity','-Infinity','NaN']);expect(scan('nan(abc_1) infx 0').values.map(String)).toEqual(['NaN','Infinity']);expect(scan('infx').matches).toBe(1);
 expect(scan('0x1p-1 0X.8P+1 0x1.8')).toEqual({matches:3,values:[0.5,1,1.5]});expect(scan('1.5.5 7').values).toEqual([1.5,0.5,7]);expect(scan('-0 +0 -0.0').values.map(v=>Object.is(v,-0))).toEqual([true,false,true]);
 // Correct rounding of decimal and hexadecimal text to binary32, ties to even, overflow and underflow.
 expect(scan('16777217 16777219 0.1').values).toEqual([16777216,16777220,f(0.1)]);expect(scan('3.4028235677973366e38 3.4028236e38 1e39').values).toEqual([f(3.4028234663852886e38),Infinity,Infinity]);
 expect(scan('1.401298464324817e-45 7.1e-46 7e-46').values).toEqual([2**-149,2**-149,0]);// 2^-150, the midpoint between 0 and the least subnormal, ties to the even 0; any excess goes up.
 const tie='7.00649232162408535461864791644958065640130970938257885878534141944895541342930300743319094181060791015625e-46';
 expect(scan(`${tie} ${tie.replace('e-46','1e-46')} 0x1.000001p0`).values).toEqual([0,2**-149,1]);
 // 1 + 2^-24 and 1 + 3*2^-24 (float32 midpoints) round to even; one more digit far out decides upward.
 expect(scan(`1.000000059604644775390625 1.000000059604644775390625${'0'.repeat(40)}1 1.000000178813934326171875`).values).toEqual([1,f(1+2**-23),f(1+2**-22)]);expect(scan(`1.0000001788139343`).values).toEqual([f(1+2**-23)]);
 const int=(text:string)=>avScan(bytes(text),'d',3);
 expect(int('4095 -3 +7')).toEqual({matches:3,values:[4095,-3,7]});expect(int('1.5 2 3')).toEqual({matches:1,values:[1]});expect(int('4294967298 -4294967295 99999999999999999999')).toEqual({matches:3,values:[2,1,-1]});expect(int('x')).toEqual({matches:0,values:[]});
 expect([' 17','0x1f','010','-9','+0x','08','9223372036854775807999','4294967298',''].map(text=>strtolBase0(bytes(text)))).toEqual([17,31,8,-9,0,0,-1,2,0]);
 // Lines longer than 511 bytes are read as two fgets lines: the tail is a line of its own.
 const rest='1 1 1\n'.repeat(7),line=(pad:number)=>`LUT_3D_SIZE 2\n${' '.repeat(pad)}0 0 0 7 7 7\n`+rest;
 expect([...parseLut3dFile('/x.cube',bytes(line(500))).lut.slice(0,6)]).toEqual([0,0,0,1,1,1]);expect(()=>parseLut3dFile('/x.cube',bytes(line(504)))).toThrow('Invalid data found when processing input');
 // A tail holding only the newline is a blank line, which the table skips.
 expect(parseLut3dFile('/x.cube',bytes(`LUT_3D_SIZE 2\n${' '.repeat(506)}0 0 0\n`+rest)).size).toBe(2);
 // CRLF files, DOMAIN lines between entries, TITLE and comments.
 const crlf=parseLut3dFile('/x.cube',bytes('TITLE "a"\r\n# c\r\nLUT_3D_SIZE 2\r\nDOMAIN_MIN 0 0 0\r\nDOMAIN_MAX 2 4 0.5\r\n'+'0.5 0.25 1\r\n'.repeat(8)));
 expect(crlf.size).toBe(2);expect(crlf.scale).toEqual([0.5,0.25,1]);expect([...crlf.lut.slice(0,3)]).toEqual([0.5,0.25,1]);
});
it('parses every LUT file layout into lut3d->lut order and reports every native init failure',()=>{
 // .cube entries run red fastest in the file and land at lut[r*size2 + g*size + b].
 const ramp=parseLut3dFile('/r.cube',bytes('LUT_3D_SIZE 2\n'+[0,1,2,3,4,5,6,7].map(i=>`${i} ${i*10} ${i*100}`).join('\n')+'\n'));
 expect([...ramp.lut.slice(3,6)]).toEqual([4,40,400]);expect([...ramp.lut.slice(12,15)]).toEqual([1,10,100]);
 const dat=parseLut3dFile('/r.dat',bytes('3DLUTSIZE 2\n'+[0,1,2,3,4,5,6,7].map(i=>`${i} 0 0`).join('\n')));expect([...dat.lut].filter((_,i)=>i%3===0)).toEqual([0,1,2,3,4,5,6,7]);
 expect(parseLut3dFile('/r.dat',bytes(datLut(33,1).replace('3DLUTSIZE 33\n',''))).size).toBe(33);
 const m3d=parseLut3dFile('/r.m3d',bytes('in 8\nout 11\nvalues b r g\n'+'1 2 3\n'.repeat(8)));expect(m3d.size).toBe(2);expect([...m3d.lut.slice(0,3)]).toEqual([f(3*f(0.1)),f(1*f(0.1)),f(2*f(0.1))]);
 expect([...parseLut3dFile('/r.3dl',bytes('h\n'+'4096 2048 1\n'.repeat(17**3))).lut.slice(0,3)]).toEqual([1,0.5,1/4096]);
 const prelut=parseLut3dFile('/p.csp',bytes(cspLut(3,2,true)));expect(prelut.prelut?.size).toBe(65536);expect(prelut.scale).toEqual([1,1,1]);expect(prelut.prelut!.min).toEqual([0,f(-0.1),0]);
 expect(parseLut3dFile('/p.csp',bytes(cspLut(3,2,false))).prelut).toBeNull();
 const identity=identityLut3d(32);expect(identity.size).toBe(32);expect(identity.lut[3*(31*1024+1*32+2)+1]).toBe(f(1*f(1/31)));expect(JSON.stringify(identity)).toBe('{"size":32}');
 const failures:readonly (readonly [string,string,string,number])[]=[
  ['/a','x','Unable to guess the format from the extension',183],['/a.txt','x',"Unrecognized '.txt' file type",234],['/a.cube','','3D LUT is empty',183],['/a.cube','LUT_3D_SIZE 1\n','Too large or invalid 3D LUT size',234],
  ['/a.cube','LUT_3D_SIZE 0x101\n','Too large or invalid 3D LUT size',234],['/a.cube','LUT_3D_SIZE 2\n0 0\n','Invalid data found when processing input',183],['/a.cube','LUT_3D_SIZE 2\nDOMAIN_MIN 0 0\n','Invalid data found when processing input',183],
  ['/a.dat','','Unexpected EOF',183],['/a.dat','3DLUTSIZE 300\n','Unexpected EOF',183],['/a.dat','3DLUTSIZE 300\n0 0 0\n','Too large or invalid 3D LUT size',234],['/a.3dl','h\n1 2\n','Invalid data found when processing input',183],['/a.m3d','in 8\n','in and out must be defined',183],
  ['/a.m3d','in 8\nout 1\n','invalid in (8) or out (1)',183],['/a.csp','CSPLUTV100\n3D\n2\n0 1\n','Unexpected EOF',183],['/a.csp','CSPLUTV100\n3D\n70000\n','Prelut size too large.',183],
  ['/a.csp','CSPLUTV100\n3D\n3\n0 1 2\n0 1 2\n3\n0 1 2\n0 1 2\n3\n0 1 2\n0 1 2\nx\n','Invalid argument',234],['/a.csp','CSPLUTV100\n3D\n3\n0 1\n','Invalid data found when processing input',183],
 ];
 for(const [path,text,message,exitCode]of failures){let error:unknown;try{parseLut3dFile(path,bytes(text));}catch(caught){error=caught;}expect(error,path+text).toMatchObject({message,exitCode,diagnostic:'invalid-arguments'});}
 for(const [path,text,message,exitCode]of [['/a.cube','LUT_1D_SIZE 65537\n','Too large or invalid 1D LUT size',234],['/a.cube','LUT_1D_SIZE 2\nLUT_1D_INPUT_RANGE 0\n','Invalid data found when processing input',183],['/a.csp','CSPLUTV100\n1D\n2\n0 1\n0 1\n2\n0 1\n0 1\n2\n0 1\n0 1\n1\n','Too large or invalid 1D LUT size',234],['/a','','Unable to guess the format from the extension',183]] as const){
  let error:unknown;try{parseLut1dFile(path,bytes(text));}catch(caught){error=caught;}expect(error,path+text).toMatchObject({message,exitCode});
 }
 const range=parseLut1dFile('/r.cube',bytes('LUT_1D_SIZE 2\nLUT_1D_INPUT_RANGE 0 2\n0 0 0\n1 1 1\n'));expect(range.scale).toEqual([0.5,0.5,0.5]);expect(identityLut1d(32).lut[0]![31]).toBe(f(31*f(1/31)));
});
it('parses lut3d, lut1d and haldclut options like native and refuses timelines and generic options',()=>{
 expect(parseLut3dOptions(null)).toMatchObject({name:'lut3d',file:null,interpolation:'tetrahedral'});expect(parseLut3dOptions(null).table.size).toBe(32);expect(Object.isFrozen(parseLut3dOptions(''))).toBe(true);
 expect(parseLut3dOptions('interp=nearest').interpolation).toBe('nearest');expect(parseLut3dOptions('interp=1+1').interpolation).toBe('tetrahedral');expect(parseLut3dOptions('clut=all:interp=max').interpolation).toBe('prism');
 expect(parseLut1dOptions(null)).toMatchObject({name:'lut1d',file:null,interpolation:'linear'});expect(parseLut1dOptions('interp=cosine').interpolation).toBe('cosine');expect(parseLut1dOptions('interp=2').interpolation).toBe('cubic');expect(parseLut1dOptions('interp=3').interpolation).toBe('cosine');
 expect(parseHaldclutOptions(null)).toMatchObject({name:'haldclut',clut:'all',interpolation:'tetrahedral',frameSync:{eofAction:'repeat',shortest:false,repeatlast:true,tsSyncMode:'default'}});
 expect(parseHaldclutOptions('first:nearest:shortest=1:eof_action=pass:repeatlast=0:ts_sync_mode=nearest')).toMatchObject({clut:'first',interpolation:'nearest',frameSync:{eofAction:'pass',shortest:true,repeatlast:false,tsSyncMode:'nearest'}});
 for(const [parse,options,message,exitCode]of [
  [parseLut3dOptions,'interp=5',"Error applying option 'interp' to filter 'lut3d': Result too large",222],[parseLut3dOptions,'interp=foo','Unable to parse "interp" option value "foo"',234],[parseLut3dOptions,'clut=2',"Error applying option 'clut' to filter 'lut3d': Result too large",222],
  [parseLut3dOptions,'bar=1',"Error applying option 'bar' to filter 'lut3d': Option not found",8],[parseLut3dOptions,'a:b:c:d',"No option name near 'd'",234],[parseLut3dOptions,'enable=1','lut3d timeline (enable) is not implemented',1],[parseLut3dOptions,'threads=2','lut3d generic option threads is not implemented',1],
  [parseLut1dOptions,'interp=-1',"Error applying option 'interp' to filter 'lut1d': Result too large",222],[parseLut1dOptions,'clut=all',"Error applying option 'clut' to filter 'lut1d': Option not found",8],[parseLut1dOptions,'enable=t','lut1d timeline (enable) is not implemented',1],
  [parseHaldclutOptions,'file=/a.cube',"Error applying option 'file' to filter 'haldclut': Option not found",8],[parseHaldclutOptions,'shortest=2x','Unable to parse "shortest" option value "2x" as boolean',234],[parseHaldclutOptions,'eof_action=3',"Error applying option 'eof_action' to filter 'haldclut': Result too large",222],[parseHaldclutOptions,'enable=1','haldclut timeline (enable) is not implemented',1],
 ] as const){let error:unknown;try{(parse as (options:string)=>unknown)(options);}catch(caught){error=caught;}expect(error,options).toMatchObject({message,exitCode});}
 // The file option reads the command's loaded files only: an empty name is fopen("")'s ENOENT, relative or unloaded names are refused.
 expect(()=>parseLut3dOptions('file=')).toThrow(': No such file or directory');expect(()=>parseLut3dOptions('file=luts/a.cube')).toThrow(VideoFilterFileRefusal);expect(()=>parseLut1dOptions('file=/nobody.cube')).toThrow('lut1d file /nobody.cube was not loaded for this command');
 expect(lut3dPixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));
 expect(lut3dExecutableFormats).toEqual(['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp']);
 for(const op of [lut3dOperator,lut1dOperator])expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(haldclutOperator.paths).toEqual(['graph','stream','actor','timed']);
 for(const [name,op]of [['lut3d',lut3dOperator],['lut1d',lut1dOperator],['haldclut',haldclutOperator]] as const){expect(videoOperator(name)).toBe(op);expect(op.refusesCommands).toBe(true);expect(op.timeline).toBeUndefined();}
});
it('installs command LUT files for parsers with reference counts, refuses conflicts and names the files a command opens',async()=>{
 const a=bytes(cubeLut(2,1)),b=bytes(cubeLut(2,2));
 await withVideoFilterFiles(new Map([['/x.cube',{bytes:a}],['/missing.cube',{errno:'ENOENT'}]]),async()=>{
  expect(videoFilterFile('/x.cube','lut3d').bytes).toBe(a);expect(()=>parseLut3dOptions('file=/missing.cube')).toThrow('/missing.cube: No such file or directory');
  const first=parseLut3dOptions('file=/x.cube'),second=parseLut3dOptions('/x.cube:interp=nearest');expect(second.table).toBe(first.table);
  // Overlapping installations share a path only with identical content.
  await withVideoFilterFiles(new Map([['/x.cube',{bytes:a.slice()}]]),async()=>{expect(parseLut3dOptions('file=/x.cube').table.size).toBe(2);});
  await expect(withVideoFilterFiles(new Map([['/x.cube',{bytes:b}]]),()=>0)).rejects.toThrow('Filter input file /x.cube is in use by a concurrent command with different contents');
  await expect(withVideoFilterFiles(new Map([['/missing.cube',{bytes:b}]]),()=>0)).rejects.toThrow('in use by a concurrent command');
  expect(videoFilterFile('/x.cube','lut3d').bytes).toBe(a);
 });
 expect(()=>videoFilterFile('/x.cube','lut3d')).toThrow('was not loaded for this command');
 await expect(withVideoFilterFiles(new Map([['/y.cube',{bytes:a}]]),()=>{throw new Error('boom');})).rejects.toThrow('boom');expect(()=>videoFilterFile('/y.cube','lut3d')).toThrow('was not loaded');
 await expect(withVideoFilterFiles(new Map([['rel.cube',{bytes:a}]]),()=>0)).rejects.toThrow('Filter input files need an absolute virtual path: rel.cube');
 expect(filterTopologyTokens("[0:v]lut3d=file=/a.cube:interp=nearest,hflip[o];[o]lut1d='/b c.cube'")).toEqual([{name:'lut3d',options:'file=/a.cube:interp=nearest'},{name:'hflip',options:null},{name:'lut1d',options:'/b c.cube'}]);
 expect(videoFilterInputFiles("lut3d=/a.cube,lut1d=file='/b c.cube':interp=cubic,lut3d,lut3d=file=,lut3d=interp=2:file=/a.cube,haldclut,lut3d=file=rel.cube")).toEqual(['/a.cube','/b c.cube','rel.cube']);
 expect(videoFilterInputFiles('lut3d=[broken')).toEqual([]);expect(videoFilterInputFiles('lut3d=a:b:c:d')).toEqual([]);
 const option=(name:string,value:string)=>({name,value});
 expect(commandFilterFiles({global:[option('-filter_complex','[0:v]lut3d=/g.cube[o]')],inputs:[{options:[option('-vf','lut1d=/ignored-input.cube')]}],outputs:[{options:[option('-vf','lut1d=file=/o.cube'),option('-filter:v','lut3d=/g.cube'),option('-af','lut3d=/audio.cube'),option('-filter:v:0','lut3d=rel.cube')]}]})).toEqual(['/g.cube','/ignored-input.cube','/o.cube']);
});
it('validates Hald CLUT levels, loads CLUT frames like update_clut_packed/planar and applies them per framesync event',()=>{
 for(const [width,height,size]of [[8,8,4],[27,27,9],[64,70,16],[125,125,25],[4096,4096,256]] as const)expect(haldclutLevel({format:'rgb24',width,height}),`${width}x${height}`).toBe(size);
 for(const [width,height]of [[9,9],[7,12],[2,2]] as const)expect(()=>haldclutLevel({format:'rgb24',width,height})).toThrow('The Hald CLUT width does not match the level');
 // A 1x1 CLUT is level 1, whose one-entry table allocate_3dlut refuses.
 expect(()=>haldclutLevel({format:'rgb24',width:1,height:3})).toThrow('Too large or invalid 3D LUT size');
 expect(()=>haldclutLevel({format:'rgb24',width:4913,height:4913})).toThrow('Too large Hald CLUT (maximum level is 16, or 4096x4096 CLUT)');
 // The packed loader walks the square in raster order into lut[i*level2 + j*level + k]; the planar one reads G, B, R planes into r, g, b.
 for(const pixelFormat of ['rgb24','abgr','gbrp'] as const){
  const clut=frame(pixelFormat,8,9,5),layout=pixelLayout(pixelFormat,8,9),lut=new Float32Array(4*16*3);loadHaldClut(clut,layout,4,8,lut);
  for(let n=0;n<64;n++){
   const x=n%8,y=Math.floor(n/8),i=n%4,j=Math.floor(n/4)%4,k=Math.floor(n/16),index=3*(i*16+j*4+k);
   const channels=pixelFormat==='gbrp'?[clut.planes[0]![y*clut.linesizes[0]!+x]!,clut.planes[1]![y*clut.linesizes[1]!+x]!,clut.planes[2]![y*clut.linesizes[2]!+x]!]:maps[pixelFormat]!.slice(0,3).map(offset=>clut.planes[0]![y*clut.linesizes[0]!+x*(pixelFormat==='rgb24'?3:4)+offset]!);
   expect([...lut.slice(index,index+3)],`${pixelFormat}/${n}`).toEqual(channels.map(v=>f(v/255)));
  }
 }
 const logs:string[]=[],context=(clut:{width:number;height:number})=>({instance:'Parsed_haldclut_0',inputs:[{format:'rgb24',width:6,height:4},{format:'rgb24',...clut}],filterThreads:1,report:{log:(_:string,level:number,text:string)=>logs.push(`${level}:${text}`)}});
 const first=createHaldclutInstance(parseHaldclutOptions('clut=first'),context({width:8,height:10})),all=createHaldclutInstance(parseHaldclutOptions('interp=trilinear'),context({width:9,height:8}));
 expect(logs).toEqual(['32:Padding at the bottom (2px) of the Hald CLUT will be ignored\n','32:Padding on the right (1px) of the Hald CLUT will be ignored\n']);
 expect(()=>createHaldclutInstance(parseHaldclutOptions(null),{...context({width:8,height:8}),inputs:[{format:'gbrap',width:6,height:4},{format:'gbrap',width:8,height:8}]})).toThrow('haldclut pixel format gbrap is not implemented');
 const main=frame('rgb24',6,4,1),clutA=frame('rgb24',8,10,2),clutB=frame('rgb24',8,10,3),options={maxFrameBytes:1<<16};
 expect(first.combine([main,null],options)).toBe(main);
 const fromA=first.combine([main,clutA],options),stillA=first.combine([main,clutB],options);expect(stillA.planes).toEqual(fromA.planes);
 const tableA=new Lut3dTable(4,new Float32Array(192),[1,1,1],null);loadHaldClut(clutA,pixelLayout('rgb24',8,10),4,8,tableA.lut);
 expect(fromA.planes).toEqual(lut3dVideoFrame(main,tableA,'tetrahedral',options).planes);
 const allA=all.combine([main,frame('rgb24',9,8,2)],options),allB=all.combine([main,frame('rgb24',9,8,3)],options);expect(allA.planes).not.toEqual(allB.planes);
 expect(()=>all.combine([main,frame('rgb24',8,8,3)],options)).toThrow('Haldclut CLUT frame differs from the configured link');expect(()=>all.combine([null,clutA],options)).toThrow('without a main frame');
});
it('rejects unsupported layouts, budgets, malformed storage and cancellation, and plans every path with format refusals',async()=>{
 const table=identityLut3d(4);
 for(const pixelFormat of ['gray','yuv420p','nv12','rgb48le','rgba64le','0rgb','rgb0','gbrap','gbrp10le','gbrpf32le'])expect(()=>lut3dVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},table,'nearest',{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgb24',3,2);
 expect(()=>lut3dVideoFrame(src,table,'prism',{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>lut1dVideoFrame({...src,planes:[]},identityLut1d(4),'linear',{maxFrameBytes:64})).toThrow('plane count');expect(()=>lut3dVideoFrame({...src,linesizes:[0]},table,'prism',{maxFrameBytes:64})).toThrow('stride or storage');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>lut3dVideoFrame(src,table,'nearest',{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');expect(()=>lut1dVideoFrame(src,identityLut1d(3),'spline',{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
 expect(()=>new Lut3dTable(1,new Float32Array(3),[1,1,1],null)).toThrow('Invalid 3D LUT table');expect(()=>new Lut1dTable(2,[new Float32Array(1),new Float32Array(2),new Float32Array(2)],[1,1,1])).toThrow('Invalid 1D LUT table');
 // Formats of pix_fmts without an eight-bit kernel here are refused at plan time, by name.
 for(const [op,format]of [[lut3dOperator,'gbrap'],[lut1dOperator,'rgb48le'],[lut3dOperator,'0rgb'],[lut1dOperator,'gbrpf32le']] as const)expect(()=>op.validate!(format,op===lut3dOperator?parseLut3dOptions(null) as never:parseLut1dOptions(null) as never),format).toThrow(`${op.name} pixel format ${format} is not implemented`);
 for(const format of lut3dExecutableFormats)expect(()=>lut3dOperator.validate!(format,parseLut3dOptions(null))).not.toThrow();
 const plan=compileVideoFilterChain('lut3d=interp=pyramid,hflip,lut1d=interp=cubic').plan('yuv420p',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['lut3d','rgb24'],['hflip','rgb24'],['lut1d','rgb24']]);expect(plan.stateBytes).toBe(0);
 expect(plan.apply(frame('yuv420p',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0}).planes[0]).toHaveLength(192);
 expect(compileVideoFilterGraph('[0:v]lut1d[o]').plan({format:'yuva420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('argb');
 expect(compileVideoFilterGraph('[0:v]split[a][b];[a][b]haldclut[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[1]!.inputs.map(input=>input.format)).toEqual(['rgb24','rgb24']);
 const actors=createFrameActors('lut3d=interp=trilinear',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['interp','nearest'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('lut3d',command,argument),command).toThrow('lut3d runtime commands are not implemented');
  const input=frame('rgb24',8,8,3);actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect(result.event!.frame.planes).toEqual(lut3dVideoFrame(input,identityLut3d(32),'trilinear',{maxFrameBytes:1<<16}).planes);}finally{actors.dispose();}
 // The random helper the LUT fixtures share stays deterministic.
 expect([lutRandom(1)(),lutRandom(1)()]).toEqual([lutRandom(1)(),lutRandom(1)()]);
});
