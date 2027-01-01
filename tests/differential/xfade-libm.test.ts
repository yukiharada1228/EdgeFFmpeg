import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fmaf,hostPowf3,hostSinf} from '@edge-ffmpeg/avfilter';
// The pinned darwin-arm64 ffmpeg calls the host libsystem_m sinf (xfade dissolve's frand) and powf (circlecrop), neither
// correctly rounded. packages/avfilter/src/xfade-libm.ts reproduces them; this compares it with the host libm itself
// over every dissolve argument of a 1024x600 frame and a stride of float operands in [2^-24, 1].
const host=process.platform==='darwin'&&process.arch==='arm64';
const source=`#include <math.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
int main(int argc,char**argv){
  volatile float c1=12.9898f,c2=78.233f;FILE*o=fopen(argv[1],"wb");
  for(int y=0;y<600;y++)for(int x=0;x<1024;x++){float s=sinf(fmaf((float)x,c1,(float)y*c2));fwrite(&s,4,1,o);}
  for(uint32_t u=0x33800000u;u<=0x3f800000u;u+=4099){float v,p;memcpy(&v,&u,4);p=powf(v,3.f);fwrite(&p,4,1,o);}
  float extra[]={-1e-5f,-0.5f,-3.f,-130.f,-2e5f,1e-3f,0.7f,0.79f,100.f,119.99f,120.f,1e6f,3e9f};
  for(unsigned i=0;i<sizeof extra/sizeof *extra;i++){float s=sinf(extra[i]);fwrite(&s,4,1,o);}
  fclose(o);return 0;
}
`;
it.skipIf(!host)('reproduces the host libm sinf over every dissolve argument and powf(x, 3) over [2^-24, 1]',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-xfade-libm-'));
 try{
  writeFileSync(join(root,'probe.c'),source);
  const built=spawnSync('cc',['-O1','-ffp-contract=off','-o',join(root,'probe'),join(root,'probe.c')],{encoding:'utf8'});expect(built.status,built.stderr).toBe(0);
  const run=spawnSync(join(root,'probe'),[join(root,'out.bin')],{encoding:'utf8'});expect(run.status,run.stderr).toBe(0);
  const values=new Float32Array(readFileSync(join(root,'out.bin')).buffer.slice(0));let index=0,mismatches=0,checked=0;const first:string[]=[];
  const check=(label:string,actual:number)=>{const expected=values[index++]!;checked++;if(!Object.is(actual,expected)){mismatches++;if(first.length<5)first.push(`${label}: ${actual} != ${expected}`);}};
  const f=Math.fround,c1=f(12.9898),c2=f(78.233);
  for(let y=0;y<600;y++)for(let x=0;x<1024;x++)check(`sinf ${x},${y}`,hostSinf(fmaf(x,c1,f(y*c2))));
  const view=new DataView(new ArrayBuffer(4));
  for(let u=0x33800000;u<=0x3f800000;u+=4099){view.setUint32(0,u);const v=view.getFloat32(0);check(`powf ${v}`,hostPowf3(v));}
  for(const v of [-1e-5,-0.5,-3,-130,-2e5,1e-3,0.7,0.79,100,119.99,120,1e6,3e9])check(`sinf ${v}`,hostSinf(f(v)));
  expect(index).toBe(values.length);expect(first.join('\n'),String(mismatches)).toBe('');expect(checked).toBeGreaterThan(600000);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
