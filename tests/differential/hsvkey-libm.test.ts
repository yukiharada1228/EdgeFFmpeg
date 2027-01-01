import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hostAtan2f,hostCosf} from '@edge-ffmpeg/avfilter';
// The pinned darwin-arm64 ffmpeg's vf_hsvkey.c calls the host libsystem_m atan2f and cosf, neither correctly rounded.
// packages/avfilter/src/xfade-libm.ts reproduces them; this compares it with the host libm itself over every eight-bit
// chroma pair atan2f sees, a stride of every float in [-8, 8] for cosf (hsvkey's |hue_key| - hue lies in [-2pi, 2pi]),
// the reduction thresholds and seeded random operands of both.
const host=process.platform==='darwin'&&process.arch==='arm64';
const source=`#include <math.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
static void put(FILE*o,float v){fwrite(&v,4,1,o);}
int main(int argc,char**argv){
  FILE*o=fopen(argv[1],"wb");float half=0.5f*255;uint32_t seed=7;
  for(int u=0;u<256;u++)for(int v=0;v<256;v++)put(o,atan2f((float)u-half,(float)v-half));
  for(uint32_t bits=0;bits<=0x41000000u;bits+=997){float x,y;uint32_t n=bits|0x80000000u;memcpy(&x,&bits,4);memcpy(&y,&n,4);put(o,cosf(x));put(o,cosf(y));}
  float extra[]={0.f,-0.f,1e-30f,7e-4f,0.78539816f,0.7853982f,1.f,3.14159265f,6.2831853f,119.99f,120.f,1e5f,8388607.f,6.7e7f,1e20f,3.4e38f,INFINITY,-INFINITY,NAN};
  int count=sizeof extra/sizeof *extra;
  for(int i=0;i<count;i++){put(o,cosf(extra[i]));for(int j=0;j<count;j++)put(o,atan2f(extra[i],extra[j]));}
  for(int i=0;i<200000;i++){uint32_t a,b;float x,y;seed=seed*1664525u+1013904223u;a=seed&0xbfffffffu;seed=seed*1664525u+1013904223u;b=seed;memcpy(&x,&a,4);memcpy(&y,&b,4);put(o,cosf(x));put(o,atan2f(x,y));}
  fclose(o);return 0;
}
`;
it.skipIf(!host)('reproduces the host libm atan2f and cosf that vf_hsvkey.c calls',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hsvkey-libm-'));
 try{
  writeFileSync(join(root,'probe.c'),source);
  const built=spawnSync('cc',['-O1','-ffp-contract=off','-o',join(root,'probe'),join(root,'probe.c')],{encoding:'utf8'});expect(built.status,built.stderr).toBe(0);
  const run=spawnSync(join(root,'probe'),[join(root,'out.bin')],{encoding:'utf8'});expect(run.status,run.stderr).toBe(0);
  const values=new Float32Array(readFileSync(join(root,'out.bin')).buffer.slice(0));let index=0,mismatches=0,checked=0;const first:string[]=[];
  const check=(label:string,actual:number)=>{const expected=values[index++]!;checked++;if(!Object.is(actual,expected)&&!(Number.isNaN(actual)&&Number.isNaN(expected))){mismatches++;if(first.length<5)first.push(`${label}: ${actual} != ${expected}`);}};
  const f=Math.fround,half=f(127.5),view=new DataView(new ArrayBuffer(4)),asFloat=(bits:number)=>{view.setUint32(0,bits>>>0);return view.getFloat32(0);};
  for(let u=0;u<256;u++)for(let v=0;v<256;v++)check(`atan2f ${u},${v}`,hostAtan2f(f(u-half),f(v-half)));
  for(let bits=0;bits<=0x41000000;bits+=997){const x=asFloat(bits),y=asFloat(bits|0x80000000);check(`cosf ${x}`,hostCosf(x));check(`cosf ${y}`,hostCosf(y));}
  const extra=[0,-0,1e-30,7e-4,0.78539816,0.7853982,1,3.14159265,6.2831853,119.99,120,1e5,8388607,6.7e7,1e20,3.4e38,Infinity,-Infinity,NaN].map(f);
  for(const x of extra){check(`cosf ${x}`,hostCosf(x));for(const y of extra)check(`atan2f ${x},${y}`,hostAtan2f(x,y));}
  let seed=7;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let i=0;i<200000;i++){const x=asFloat(next()&0xbfffffff),y=asFloat(next());check(`cosf ${x}`,hostCosf(x));check(`atan2f ${x},${y}`,hostAtan2f(x,y));}
  expect(index).toBe(values.length);expect(first.join('\n'),String(mismatches)).toBe('');expect(checked).toBeGreaterThan(2600000);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
