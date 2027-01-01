import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';
import {loadMp4VideoEdits} from '../helpers/mp4-video-edits.js';

// Raw H.264 elementary streams (-f h264, .h264/.264) written by stream copy, compared byte for byte with the pinned
// reference: AVCC inputs (MP4/MOV, Matroska) through the auto-inserted h264_mp4toannexb, and Annex B MPEG-TS input passed
// through, on the backend API and the Node CLI launcher. Refusals create no output.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-h264raw-'));
  const corpus=loadH264Mp4Corpus();for(const row of corpus.inputs)writeFileSync(join(root,`${row.id}.mp4`),Buffer.from(row.data,'base64'));
  for(const name of readdirSync('tests/fixtures/matroska').filter(file=>file.endsWith('.mkv')))copyFileSync(join('tests/fixtures/matroska',name),join(root,name));
  for(const name of readdirSync('tests/fixtures/mpegts').filter(file=>file.endsWith('.m2t')))copyFileSync(join('tests/fixtures/mpegts',name),join(root,name.replace(/\.m2t$/,'.ts')));
});
afterAll(()=>{console.log(`h264 raw muxer differential: ${commands} commands compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});}
const budget={maxResidentBytes:128*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:60000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
/** Native writes <name>.native.<ext> from a relative argv; Edge writes /<name>.edge.<ext> from the same argv with absolute VFS paths. */
async function compare(name:string,inputArgs:readonly string[],input:string,outputArgs:readonly string[],extension='h264'):Promise<Buffer>{
  const result=run([...inputArgs,'-i',input,...outputArgs,'-y',`${name}.native.${extension}`]);
  expect(result.status,`${name} native ${result.stderr}`).toBe(0);
  const edged=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,`/${name}.edge.${extension}`]);
  expect(edged.exitCode,name+' '+JSON.stringify(edged.diagnostics)).toBe(0);
  const expected=readFileSync(join(root,`${name}.native.${extension}`)),actual=readFileSync(join(root,`${name}.edge.${extension}`));
  expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);commands++;
  return expected;
}
const startsAnnexB=(bytes:Buffer)=>bytes.subarray(0,4).equals(Buffer.from([0,0,0,1]));

it('matches Native for H.264 stream copy of every frozen MP4 input, including the cropped HD inputs',async()=>{
  const corpus=loadH264Mp4Corpus();expect(corpus.inputs.length).toBe(26);
  for(const row of corpus.inputs){
    const bytes=await compare('mp4-'+row.id,[],`${row.id}.mp4`,['-c:v','copy','-an']);
    expect(startsAnnexB(bytes),row.id).toBe(true);
  }
},240000);

it('matches Native MP4 option shapes: -f h264/.264, declared input, maps, codec spellings, -frames and -fflags autobsf',async()=>{
  await compare('mp4-declared',['-f','mp4'],'manual.mp4',['-vcodec','copy','-f','h264'],'raw');
  await compare('mp4-264',[],'cabac-1.mp4',['-c','copy'],'264');
  await compare('mp4-upper',[],'cavlc-1.mp4',['-codec:v','copy'],'H264');
  await compare('mp4-multi-auto',[],'multi.mp4',['-c','copy']);
  await compare('mp4-multi-second',[],'multi.mp4',['-map','0:v:1','-c:v:0','copy']);
  await compare('mp4-multi-first',[],'multi.mp4',['-map','0:0','-c:0','copy','-bitexact']);
  await compare('mp4-frames',[],'moving-high-cabac-temporal-normal.mp4',['-frames:v','5','-c','copy']);
  await compare('mp4-vframes',[],'moving-main-cavlc-spatial-normal.mp4',['-vframes','1','-c','copy']);
  await compare('mp4-fflags-plus',[],'manual.mp4',['-c','copy','-fflags','+bitexact']);
  // -fflags without a sign replaces the default AVFMT_FLAG_AUTO_BSF: no filter, AVCC packets written as they are.
  const avcc=await compare('mp4-fflags-replace',[],'manual.mp4',['-c','copy','-fflags','bitexact']);
  expect(startsAnnexB(avcc)).toBe(false);
  await compare('mp4-fflags-noauto',[],'moving-high-cabac-spatial-none.mp4',['-c','copy','-fflags','-autobsf']);
  await compare('mp4-fflags-readd',[],'moving-high-cabac-spatial-none.mp4',['-c','copy','-fflags','bitexact+autobsf']);
},240000);

it('matches Native for the 71 edited MP4 inputs, whose edit lists flag discarded samples',async()=>{
  const rows=loadMp4VideoEdits().inputs;expect(rows.length).toBe(71);
  for(const row of rows){writeFileSync(join(root,`edit-${row.id}.mp4`),Buffer.from(row.input,'base64'));await compare('edit-'+row.id,[],`edit-${row.id}.mp4`,['-map','0:v:0','-c','copy']);}
},240000);

/** Rewrites the first avcC of a file whose moov follows mdat (chunk offsets unchanged) with other SPS/PPS lists. */
function craftAvcC(source:string,target:string,edit:(sps:Buffer[],pps:Buffer[])=>[Buffer[],Buffer[]]):void{
  const b=readFileSync(join(root,source)),children:Record<string,number>={moov:8,trak:8,mdia:8,minf:8,stbl:8,stsd:16,avc1:86};
  const find=(start:number,end:number,chain:{o:number;size:number}[]):{o:number;size:number}[]|null=>{for(let o=start;o<end;){const size=b.readUInt32BE(o),type=b.toString('latin1',o+4,o+8);if(type==='avcC')return [...chain,{o,size}];if(children[type]){const found=find(o+children[type]!,o+size,[...chain,{o,size}]);if(found)return found;}o+=size;}return null;};
  const chain=find(0,b.length,[])!,box=chain.at(-1)!;expect(b.indexOf('mdat')).toBeLessThan(chain[0]!.o);
  const p=b.subarray(box.o+8,box.o+box.size);let at=5;const sps:Buffer[]=[],pps:Buffer[]=[];
  for(let n=p[at++]!&31;n>0;n--){const l=p.readUInt16BE(at);sps.push(p.subarray(at+2,at+2+l));at+=2+l;}
  for(let n=p[at++]!;n>0;n--){const l=p.readUInt16BE(at);pps.push(p.subarray(at+2,at+2+l));at+=2+l;}
  const [newSps,newPps]=edit(sps,pps),list=(units:Buffer[])=>units.flatMap(unit=>[Buffer.from([unit.length>>8,unit.length&255]),unit]);
  const payload=Buffer.concat([p.subarray(0,5),Buffer.from([0xe0|newSps.length]),...list(newSps),Buffer.from([newPps.length]),...list(newPps),p.subarray(at)]),delta=payload.length-p.length;
  const header=Buffer.alloc(8);header.writeUInt32BE(payload.length+8);header.write('avcC',4,'latin1');
  const out=Buffer.concat([b.subarray(0,box.o),header,payload,b.subarray(box.o+box.size)]);
  for(const parent of chain.slice(0,-1))out.writeUInt32BE(parent.size+delta,parent.o);
  writeFileSync(join(root,target),out);
}

it('matches Native for multiple and missing avcC parameter sets, with and without in-band SPS/PPS',async()=>{
  const variants:[string,(sps:Buffer[],pps:Buffer[])=>[Buffer[],Buffer[]]][]=[
    ['double',(sps,pps)=>[[sps[0]!,sps[0]!],[pps[0]!,pps[0]!]]],
    ['sps2-pps1',(sps,pps)=>[[sps[0]!,sps[0]!.subarray(0,sps[0]!.length-1)],pps]],
    ['nopps',sps=>[sps,[]]],
    ['nosps',(_,pps)=>[[],pps]],
    ['empty',()=>[[],[]]],
  ];
  // manual carries in-band SPS/PPS; cabac-1 relies on the avcC sets.
  for(const input of ['manual','cabac-1','skip-direct'])for(const [name,edit] of variants){craftAvcC(`${input}.mp4`,`${name}-${input}.mp4`,edit);await compare(`avcc-${name}-${input}`,[],`${name}-${input}.mp4`,['-c','copy']);}
},240000);

/** The first box of `type` under the moov/trak/mdia/minf/stbl/stsd/avc1 chain. */
function box(b:Buffer,type:string):{o:number;size:number}{
  const children:Record<string,number>={moov:8,trak:8,mdia:8,minf:8,stbl:8,stsd:16,avc1:86};
  const find=(start:number,end:number):{o:number;size:number}|null=>{for(let o=start;o+8<=end;){const size=b.readUInt32BE(o),name=b.toString('latin1',o+4,o+8);if(size<8)return null;if(name===type)return {o,size};if(children[name]){const found=find(o+children[name]!,o+size);if(found)return found;}o+=size;}return null;};
  return find(0,b.length)!;
}
/** Byte ranges of the samples of the single video track (stsz, stsc, stco). */
function sampleRanges(b:Buffer):{offset:number;size:number}[]{
  const stsz=box(b,'stsz'),stsc=box(b,'stsc'),stco=box(b,'stco'),count=b.readUInt32BE(stsz.o+16),sizes:number[]=[];
  for(let i=0;i<count;i++)sizes.push(b.readUInt32BE(stsz.o+20+4*i));
  const runs:[number,number][]=[];for(let i=0;i<b.readUInt32BE(stsc.o+12);i++)runs.push([b.readUInt32BE(stsc.o+16+12*i),b.readUInt32BE(stsc.o+20+12*i)]);
  const out:{offset:number;size:number}[]=[];
  for(let chunk=0;chunk<b.readUInt32BE(stco.o+12)&&out.length<count;chunk++){
    let perChunk=0;for(const [first,samples] of runs)if(chunk+1>=first)perChunk=samples;
    let offset=b.readUInt32BE(stco.o+16+4*chunk);
    for(let k=0;k<perChunk&&out.length<count;k++){out.push({offset,size:sizes[out.length]!});offset+=sizes[out.length-1]!;}
  }
  return out;
}
/** Offsets of the NAL units (header byte) of one 4-byte length-prefixed sample. */
function nalOffsets(b:Buffer,sample:{offset:number;size:number}):number[]{const out:number[]=[];for(let p=sample.offset;p<sample.offset+sample.size;){const size=b.readUInt32BE(p);out.push(p+4);p+=4+size;}return out;}
/** Writes a copy of `source` after an in-place edit (no sizes change, so every offset stays valid). */
function edited(source:string,target:string,edit:(b:Buffer)=>void):string{const b=Buffer.from(readFileSync(join(root,source)));edit(b);writeFileSync(join(root,target),b);return target;}

it('takes AV_PKT_FLAG_KEY from the h264 parser (IDR, recovery point SEI, the I-slice heuristic), not from the stss sync samples',async()=>{
  const args=['-c','copy'];
  // stss names later samples than the parser's first keyframe: Native starts at the IDR in sample 1 all the same.
  const plain=await compare('stss-plain',[],'cabac-1.mp4',args);
  const stss=(source:string,entries:number[])=>(b:Buffer)=>{const table=box(b,'stss');expect(b.readUInt32BE(table.o+12)).toBe(entries.length);entries.forEach((entry,i)=>b.writeUInt32BE(entry,table.o+16+4*i));void source;};
  for(const [source,entries] of [['cabac-1',[2,4]],['cabac-1',[3,4]],['cabac-1',[4,5]],['manual',[2,4]],['manual',[3,5]]] as const){
    const name=`stss-${source}-${entries.join('-')}`,bytes=await compare(name,[],edited(`${source}.mp4`,`${name}.mp4`,stss(source,[...entries])),args);
    if(source==='cabac-1')expect(bytes.equals(plain),name).toBe(true);
  }
  const last=sampleRanges(readFileSync(join(root,'moving-main-cabac-temporal-normal.mp4'))).length;
  await compare('stss-moving-last',[],edited('moving-main-cabac-temporal-normal.mp4','stss-moving-last.mp4',stss('moving',[last])),args);
  // IDR slices rewritten as non-IDR slices (nal_ref_idc 3 or 0): the key then comes from the I-slice heuristic (SPS
  // max_num_ref_frames and PPS num_ref_idx_l0_default_active both at most one) or from a later IDR, or never.
  const flip=(header:number,which:'first'|'all')=>(b:Buffer)=>{for(const [index,sample] of sampleRanges(b).entries()){if(which==='first'&&index)break;for(const at of nalOffsets(b,sample))if((b[at]!&0x1f)===5)b[at]=header;}};
  const outputs=new Map<string,number>();
  for(const source of ['cabac-1','cavlc-0','manual','skip-direct','moving-main-cabac-temporal-normal','moving-high-cavlc-spatial-none'])for(const [label,header,which] of [['ref',0x61,'first'],['disposable',0x01,'first'],['all',0x61,'all']] as const){
    const name=`nonidr-${label}-${source}`,bytes=await compare(name,[],edited(`${source}.mp4`,`${name}.mp4`,flip(header,which)),args);outputs.set(name,bytes.length);
  }
  // Native derives different starting points across these shapes (including empty outputs when no packet is a keyframe).
  expect(new Set(outputs.values()).size).toBeGreaterThan(3);expect([...outputs.values()]).toContain(0);
  // The x264 user data SEI of sample 1 rewritten as a recovery point message followed by a shorter user data message,
  // with the IDR slice made non-IDR: the recovery point alone makes sample 1 a keyframe. An out-of-range
  // recovery_frame_cnt fails the SEI instead.
  const recovery=(payload:number[])=>(b:Buffer)=>{
    const sample=sampleRanges(b)[0]!,[sei,slice]=nalOffsets(b,sample) as [number,number],length=b.readUInt32BE(sei-4);
    expect(b.subarray(sei,sei+5).toString('hex')).toBe('0605ffff66');
    const rest=length-1-(2+payload.length)-1-3-1,message=b.subarray(sei+5,sei+5+rest);
    const rewritten=Buffer.from([0x06,0x06,payload.length,...payload,0x05,0xff,0xff,rest-510,...message,0x80]);expect(rewritten.length).toBe(length);
    rewritten.copy(b,sei);b[slice]=0x41;
  };
  const moving='moving-main-cabac-temporal-normal.mp4';
  const recovered=await compare('sei-recovery',[],edited(moving,'sei-recovery.mp4',recovery([0x84])),args);
  const unrecovered=await compare('sei-recovery-range',[],edited(moving,'sei-recovery-range.mp4',recovery([0x00,0x00,0xff,0xff])),args);
  expect(recovered.length).toBeGreaterThan(unrecovered.length);
  // A zero-size sample never leaves parse_packet (its bytes moved into the next sample).
  await compare('zero-sample',[],edited('cabac-1.mp4','zero-sample.mp4',b=>{const table=box(b,'stsz'),second=b.readUInt32BE(table.o+24),third=b.readUInt32BE(table.o+28);b.writeUInt32BE(0,table.o+24);b.writeUInt32BE(second+third,table.o+28);}),args);
  // A failing SEI message type before the recovery point would end Native's walk; that is refused by name.
  edited(moving,'sei-fallible.mp4',b=>{recovery([0x84])(b);const sei=nalOffsets(b,sampleRanges(b)[0]!)[0]!;b[sei+1]=4;b[sei+2]=1;b[sei+4]=6;b[sei+5]=1;b[sei+6]=0x84;});
  const refused=await edge(['-y','-i','/sei-fallible.mp4','-c','copy','/sei-fallible.edge.h264']);
  expect(refused.exitCode).not.toBe(0);expect(refused.diagnostics.at(-1)?.message).toMatch(/recovery point SEI after other SEI message types/);expect(existsSync(join(root,'sei-fallible.edge.h264'))).toBe(false);
},240000);

it('matches Native for malformed avcC records: no parser keyframe gives an empty file, a filter that cannot initialise gives status 183',async()=>{
  // The avcC of cabac-1 is 01 4d 4c 0b ff e1 000c <SPS> 01 0004 <PPS>.
  const bytes=(edits:[number,number][])=>(b:Buffer)=>{const avcc=box(b,'avcC').o+8;expect(b.readUInt32BE(avcc-8)).toBe(35);for(const [at,value] of edits)b[avcc+at]=value;};
  const variants:[string,(b:Buffer)=>void][]=[
    ['sps-count',bytes([[5,0xe2]])],['sps-length',bytes([[6,0xff],[7,0xff]])],['length-size-3',bytes([[4,0xfe]])],['length-size-1',bytes([[4,0xfc]])],['start-code',bytes([[0,0],[1,0],[2,1]])],
  ];
  for(const [name,edit] of variants){const out=await compare(`avcc-bad-${name}`,[],edited('cabac-1.mp4',`avcc-bad-${name}.mp4`,edit),['-c','copy']);expect(out.length,name).toBe(0);}
  // Records shorter than 7 bytes and an empty record: ff_h264_decode_extradata leaves nal_length_size 0 (or parses Annex B).
  craftRecord('cabac-1.mp4','avcc-bad-short.mp4',old=>old.subarray(0,5));craftRecord('cabac-1.mp4','avcc-bad-empty.mp4',()=>Buffer.alloc(0));
  for(const name of ['short','empty'])expect((await compare(`avcc-bad-${name}`,[],`avcc-bad-${name}.mp4`,['-c','copy'])).length,name).toBe(0);
  // Without the PPS count byte the parser still decodes the record (the count reads the zero padding), so the IDR is a
  // keyframe; h264_mp4toannexb reserves that byte and fails to initialise on the first packet.
  craftRecord('cabac-1.mp4','avcc-bad-nopc.mp4',old=>old.subarray(0,20));
  const reference=run(['-i','avcc-bad-nopc.mp4','-c','copy','-y','avcc-bad-nopc.native.h264']);
  expect(reference.status).toBe(183);expect(reference.stderr).toContain('Global extradata truncated, corrupted stream or invalid MP4/AVCC bitstream');
  expect(reference.stderr).toContain('Error submitting a packet to the muxer: Invalid data found when processing input');
  const result=await edge(['-y','-i','/avcc-bad-nopc.mp4','-c','copy','/avcc-bad-nopc.edge.h264']);
  expect(result.exitCode).toBe(183);expect(result.diagnostics.map(entry=>entry.message)).toEqual(['Global extradata truncated, corrupted stream or invalid MP4/AVCC bitstream','Error submitting a packet to the muxer: Invalid data found when processing input']);
  expect(existsSync(join(root,'avcc-bad-nopc.edge.h264'))).toBe(false);commands++;
  // -fflags -autobsf never initialises the filter: the AVCC packets are written as they are.
  await compare('avcc-bad-nopc-noauto',[],'avcc-bad-nopc.mp4',['-c','copy','-fflags','-autobsf']);
},120000);
/** Replaces the avcC payload of a file whose moov follows mdat (chunk offsets unchanged). */
function craftRecord(source:string,target:string,edit:(old:Buffer)=>Buffer):void{
  const b=readFileSync(join(root,source)),children:Record<string,number>={moov:8,trak:8,mdia:8,minf:8,stbl:8,stsd:16,avc1:86};
  const find=(start:number,end:number,chain:{o:number;size:number}[]):{o:number;size:number}[]|null=>{for(let o=start;o<end;){const size=b.readUInt32BE(o),type=b.toString('latin1',o+4,o+8);if(type==='avcC')return [...chain,{o,size}];if(children[type]){const found=find(o+children[type]!,o+size,[...chain,{o,size}]);if(found)return found;}o+=size;}return null;};
  const chain=find(0,b.length,[])!,record=chain.at(-1)!;expect(b.indexOf('mdat')).toBeLessThan(chain[0]!.o);
  const payload=edit(b.subarray(record.o+8,record.o+record.size)),delta=payload.length+8-record.size,header=Buffer.alloc(8);header.writeUInt32BE(payload.length+8);header.write('avcC',4,'latin1');
  const out=Buffer.concat([b.subarray(0,record.o),header,payload,b.subarray(record.o+record.size)]);for(const parent of chain.slice(0,-1))out.writeUInt32BE(parent.size+delta,parent.o);
  writeFileSync(join(root,target),out);
}

it('matches Native for H.264 stream copy from Matroska inputs (avcC CodecPrivate) with maps and frame limits',async()=>{
  const files=['h264-reorder2','h264-reorder1-pcm','h264-noreorder-offset','h264-flac-pcm'];
  for(const name of files){const bytes=await compare('mkv-'+name,[],`${name}.mkv`,['-c','copy']);expect(startsAnnexB(bytes),name).toBe(true);}
  await compare('mkv-declared',['-f','matroska'],'h264-reorder2.mkv',['-map','0:v','-c:v','copy','-f','h264'],'es');
  await compare('mkv-frames',[],'h264-reorder1-pcm.mkv',['-frames:v','4','-c','copy','-an']);
  await compare('mkv-noauto',[],'h264-flac-pcm.mkv',['-c','copy','-fflags','-autobsf']);
},120000);

it('passes MPEG-TS (Annex B) H.264 through unchanged from the first keyframe',async()=>{
  const files=readdirSync(root).filter(name=>name.endsWith('.ts')&&name.startsWith('h264-')).map(name=>name.slice(0,-3)).sort();
  expect(files.length).toBe(8);
  for(const name of files)await compare('ts-'+name,[],`${name}.ts`,['-c','copy']);
  await compare('ts-declared',['-f','mpegts'],'h264-b2-mp3-44k.ts',['-map','0:v:0','-c:v','copy','-an']);
  await compare('ts-frames',[],'h264-long-mp3-vbr.ts',['-frames:v','9','-c','copy']);
  await compare('ts-noauto',[],'h264-main-b1.ts',['-c','copy','-fflags','-autobsf']);
},120000);

it('produces the same bytes through the Node CLI launcher for MP4, Matroska and MPEG-TS inputs',()=>{
  // Parser keyframes against a later stss entry, and an avcC whose length size leaves the parser without keyframes.
  edited('cabac-1.mp4','cli-stss.mp4',b=>{const table=box(b,'stss');b.writeUInt32BE(3,table.o+16);});
  edited('cabac-1.mp4','cli-lengthsize.mp4',b=>{b[box(b,'avcC').o+12]=0xfe;});
  for(const [name,file] of [['mp4','moving-main-cabac-temporal-normal.mp4'],['mkv','h264-reorder2.mkv'],['ts','h264-aac.ts'],['stss','cli-stss.mp4'],['lengthsize','cli-lengthsize.mp4']] as const){
    const expected=run(['-i',file,'-c','copy','-y',`cli-${name}.native.h264`]);expect(expected.status,expected.stderr).toBe(0);
    const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i','/'+file,'-c','copy',`/cli-${name}.edge.h264`],{encoding:'utf8',timeout:120000});
    expect(result.status,result.stderr+result.stdout).toBe(0);
    expect(Buffer.compare(readFileSync(join(root,`cli-${name}.edge.h264`)),readFileSync(join(root,`cli-${name}.native.h264`))),name).toBe(0);commands++;
  }
},120000);

it('refuses encoding, non-H.264 and extra streams with the Native messages and statuses before creating output',async()=>{
  run(['-f','lavfi','-i','sine=frequency=500:sample_rate=48000:duration=1','-c:a','aac','-y','aac.mp4']);
  const cases:[string[],string,number][]=[
    [['-i','manual.mp4'],'Automatic encoder selection failed Default encoder for format h264 (codec h264) is probably disabled. Please choose an encoder manually.',8],
    [['-i','manual.mp4','-c:v','libx264'],"Unknown encoder 'libx264'",8],
    [['-i','manual.mp4','-c:v','h264'],"Unknown encoder 'h264'",8],
    [['-i','aac.mp4','-c','copy'],'Output file does not contain any stream',234],
    [['-i','aac.mp4','-map','0:a','-c','copy'],'h264 muxer does not support any stream of type audio',234],
    [['-i','aac.mp4','-map','0:a'],'Automatic encoder selection failed Default encoder for format h264 (codec none) is probably disabled. Please choose an encoder manually.',8],
    [['-i','multi.mp4','-map','0','-c','copy'],'h264 muxer does not support more than one stream of type video',234],
    [['-i','rawvideo-gray.mkv','-c','copy'],'h264 muxer supports only codec h264 for type video',234],
    [['-i','h264-reorder1-pcm.mkv','-map','0','-c','copy'],'h264 muxer does not support any stream of type audio',234],
    [['-i','h264-aac.ts','-map','0','-c','copy'],'h264 muxer does not support any stream of type audio',234],
    [['-i','mp2-44k.ts','-c','copy'],'Output file does not contain any stream',234],
  ];
  for(const [index,[args,message,status]] of cases.entries()){
    const output=`refuse-${index}.h264`,reference=run([...args,'-y',`native-${output}`]);
    expect(reference.status,args.join(' ')).toBe(status);expect(reference.stderr,args.join(' ')).toContain(message);
    const result=await edge(['-y',...args.map(value=>value.includes('.')?'/'+value:value),'/'+output]);
    expect(result.exitCode,args.join(' ')).toBe(status);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toBe(message);
    expect(existsSync(join(root,output)),args.join(' ')).toBe(false);commands++;
  }
  // Unported shapes are refused by name before any output.
  const refusals:[string[],RegExp][]=[
    [['-i','/manual.mp4','-c','copy','-fflags','+genpts'],/only bitexact and autobsf/],
    [['-i','/manual.mp4','-c','copy','-bsf:v','h264_mp4toannexb'],/Unsupported option/],
    [['-ss','1','-i','/manual.mp4','-c','copy'],/Unsupported/],
    [['-i','/manual.mp4','-c','copy','-t','1'],/Unsupported output option/],
    [['-i','/manual.mp4','-c:v','mpeg4'],/only stream copy/],
  ];
  for(const [index,[args,message]] of refusals.entries()){
    const result=await edge(['-y',...args,`/unported-${index}.h264`]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(message);
    expect(existsSync(join(root,`unported-${index}.h264`))).toBe(false);
  }
},120000);

it('fails with Native status 183 on a packet the filter rejects and writes no partial output',async()=>{
  const source=readFileSync(join(root,'moving-main-cabac-temporal-normal.mp4')),fault=loadH264Mp4Corpus().faults.find(row=>row.mode==='late-length')!;
  const broken=Buffer.from(source);broken.writeUInt32BE(0x00ffffff,fault.lengthOffset!);writeFileSync(join(root,'broken-length.mp4'),broken);
  const reference=run(['-i','broken-length.mp4','-c','copy','-y','broken.native.h264']);
  expect(reference.status).toBe(183);expect(reference.stderr).toContain('Error applying bitstream filters to an output packet for stream #0: Invalid data found when processing input');
  const result=await edge(['-y','-i','/broken-length.mp4','-c','copy','/broken.edge.h264']);
  expect(result.exitCode).toBe(183);expect(result.diagnostics.at(-1)?.message).toBe('Error applying bitstream filters to an output packet for stream #0: Invalid data found when processing input');
  // Native keeps the packets before the failure; the port publishes nothing.
  expect(readFileSync(join(root,'broken.native.h264')).length).toBeGreaterThan(0);expect(existsSync(join(root,'broken.edge.h264'))).toBe(false);
},60000);
