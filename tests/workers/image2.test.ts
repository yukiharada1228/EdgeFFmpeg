import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();let mf:Miniflare;
interface Result {exitCode:number;diagnostics:unknown;outputs:string[];files:{name:string;data:number[]}[];temporary:number;writes:number;maxWrite:number;opens:number}
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/image2-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
const pattern=(length:number,salt:number)=>Uint8Array.from({length},(_,i)=>(i*41+salt*13+(i>>4))&255);
const cases:readonly {readonly format:string;readonly width:number;readonly height:number;readonly after:readonly string[];readonly output:string;readonly preexisting?:readonly string[]}[]=[
  {format:'yuv420p',width:7,height:5,after:[],output:'f_%03d.bmp'},
  {format:'rgb24',width:9,height:4,after:['-start_number','5'],output:'p%d.ppm'},
  {format:'rgba',width:6,height:6,after:['-frame_pts','1','-r','10'],output:'q%02d.qoi'},
  {format:'gray',width:5,height:3,after:['-vf','vflip'],output:'g%d.pgm'},
  {format:'rgb24',width:4,height:4,after:[],output:'a%d.pam'},
  {format:'yuv420p',width:6,height:4,after:[],output:'y%d.pgmyuv'},
  {format:'gray',width:9,height:3,after:[],output:'m%d.pbm'},
  {format:'bgr24',width:3,height:3,after:['-update','1'],output:'last.bmp',preexisting:['last.bmp']},
  {format:'bgr24',width:3,height:3,after:[],output:'f%d.bmp',preexisting:['f1.bmp','f9.bmp']},
  {format:'bgr24',width:3,height:3,after:[],output:'one.bmp'},
];
it('publishes native image2 sequences as separate R2 objects without staging residue',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-image2-r2-'));let files=0;
  try{
    for(const [index,row] of cases.entries()){
      const input=pattern(pixelLayout(row.format,row.width,row.height).bytes*4,index+1),before=['-f','rawvideo','-pixel_format',row.format,'-s',`${row.width}x${row.height}`,'-framerate','5'];
      const out=join(directory,String(index));mkdirSync(out);writeFileSync(join(directory,`in-${index}`),input);for(const name of row.preexisting??[])writeFileSync(join(out,name),Uint8Array.of(7,7,7));
      const native=spawnSync('.build/reference/ffmpeg',['-v','error','-nostdin','-y',...before,'-i',join(directory,`in-${index}`),...row.after,join(out,row.output)],{encoding:'utf8',timeout:20000});
      const result=await (await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before:['-y',...before],after:row.after,output:row.output,arithmetic,preexisting:row.preexisting??[]})})).json() as Result;
      const label=`${row.format} ${row.after.join(' ')} ${row.output}`;
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)} ${native.stderr}`).toBe(native.status);
      const expected=readdirSync(out).sort();
      expect(result.files.map(file=>file.name).sort(),label).toEqual(expected);
      for(const file of result.files)expect(Buffer.from(file.data).equals(readFileSync(join(out,file.name))),`${label} ${file.name}`).toBe(true);
      const written=expected.filter(name=>!(row.preexisting??[]).includes(name)||readFileSync(join(out,name)).length!==3);
      expect([...result.outputs].sort(),label).toEqual(written.map(name=>'/output/'+name).sort());
      expect(result.temporary,label).toBe(0);expect(result.maxWrite,label).toBeLessThanOrEqual(4096);
      files+=result.files.length;
    }
    expect(files).toBe(39);
  }finally{rmSync(directory,{recursive:true,force:true});}
},120000);
