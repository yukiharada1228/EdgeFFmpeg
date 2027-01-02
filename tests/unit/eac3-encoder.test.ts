import {describe,expect,it} from 'vitest';
import {Ac3BitReader,Ac3Decoder,Ac3Encoder,Ac3EncodeError,ac3BitAllocationMayFail,ac3FrameSizer,crc16Ansi,parseAc3Header,planAc3Encoder,AC3_ENCODER_CHANNEL_LAYOUTS,AC3_ENCODER_SAMPLE_RATES} from '@edge-ffmpeg/avcodec';
import {parseArgv} from '@edge-ffmpeg/cli';
import {ac3EncodeRequested,compileAc3Request,eac3Dec3} from '../../packages/avformat/src/ac3-encode.js';

const popcount=(v:number)=>{let n=0;for(;v;v&=v-1)n++;return n;};
const KBPS=[32,40,48,56,64,80,96,112,128,160,192,224,256,320,384,448,512,576,640];
/** ETSI TS 102 366 Table E.1.3 (frame exponent strategy combinations), restated as strings of the six chexpstr values. */
const FRAME_STRATEGIES=['100000','100003','100020','100033','200200','200203','200320','200333','201000','202003','202020','202033','203200','203203','203320','203333',
 '310000','310003','320020','320033','320200','320203','320320','320333','331000','332003','332020','332033','333200','333203','333320','333333'];
/**
 * Independent restatement of the E-AC-3 rate selection: the most blocks per frame (6, 3, 2, 1) whose 2048-word frame can
 * carry the bit rate, the words per frame of the average frame, lowered until the 1536-sample rate check (as upstream
 * writes it) no longer exceeds the bit rate, and the nearest AC-3 table rate (the lower on a tie) for the tables.
 */
function naivePlan(fbw:number,requested:bigint,rate:number):{numBlocks:number;frameSizeMin:number;frameSizeCode:number;bitRate:number}|string{
 const bitRate=requested===0n?[0,96000,192000,320000,384000,448000][fbw]!:Number(requested);
 let chosen=0,min=0,max=0;
 for(const blocks of [6,3,2,1]){
  max=Math.floor(2048*rate/(256*blocks))*16;min=Math.ceil(rate/(256*blocks))*16;chosen=blocks;
  if(bitRate<=max)break;
 }
 if(bitRate<min||bitRate>max)return `invalid bit rate. must be ${min} to ${max} for this sample rate`;
 let words=Number(BigInt(Math.floor(bitRate/16))*BigInt(256*chosen)/BigInt(rate));
 while(words>1&&Math.floor(words*rate/1536)*16>bitRate)words--;
 let code=0;for(let i=1;i<KBPS.length;i++)if(Math.abs(KBPS[i]!*1000-bitRate)<Math.abs(KBPS[code]!*1000-bitRate))code=i;
 return {numBlocks:chosen,frameSizeMin:2*words,frameSizeCode:2*code,bitRate};
}
function signal(samples:number,channels:number,seed:number):Float64Array{
 const out=new Float64Array(samples*channels);let state=seed>>>0||1;
 for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  // Alternate steady tones with bursts so both the frame and the per-block exponent strategy syntaxes occur.
  const burst=Math.floor(n/700)%3===1?0.4*Math.sin(n*(0.09+0.03*c))*Math.sin(n*0.002):0;
  out[n*channels+c]=0.5*Math.sin(n*(0.013+0.007*c))+0.03*((state/4294967296)*2-1)+burst;
 }
 return out;
}
function planes(values:Float64Array,channels:number,frame:number,frameSamples:number){
 return Array.from({length:channels},(_,c)=>{const plane=new Float32Array(frameSamples);for(let i=0;i<frameSamples;i++)plane[i]=Math.fround(values[(frame*frameSamples+i)*channels+c]??0);return plane;});
}
/** Reads the E-AC-3 syncinfo, bsi and audfrm fields this encoder writes (ETSI TS 102 366 E.1.2) up to the exponent strategies. */
function readFrameHeader(packet:Uint8Array){
 let at=0;const bits=(n:number)=>{let v=0;for(let i=0;i<n;i++,at++)v=(v<<1)|((packet[at>>3]!>>(7-(at&7)))&1);return v;};
 const h={sync:bits(16),strmtyp:bits(2),substreamid:bits(3),frmsiz:bits(11),fscod:bits(2),numblkscod:bits(2),acmod:bits(3),lfeon:bits(1),bsid:bits(5),dialnorm:bits(5),compre:bits(1),mixmdate:bits(1),infomdate:bits(1),dsurmod:-1,expstre:1,ahte:0,frameStrategies:[] as number[],blockStrategies:[] as number[][],cplinu:[] as number[],converter:[] as number[]};
 if(h.infomdate){bits(3);bits(1);bits(1);if(h.acmod===2){h.dsurmod=bits(2);bits(2);}if(h.acmod>=6)bits(2);if(bits(1))bits(8);bits(1);}
 const blocks=[1,2,3,6][h.numblkscod]!;
 if(blocks!==6)bits(1);
 expect(bits(1)).toBe(0);
 if(blocks===6){h.expstre=bits(1);h.ahte=bits(1);}
 expect([bits(2),bits(1),bits(1),bits(1),bits(1),bits(1),bits(1),bits(1),bits(1)]).toEqual([0,0,0,0,0,0,0,0,0]);
 if(h.acmod>1){h.cplinu.push(bits(1));for(let b=1;b<blocks;b++)h.cplinu.push(bits(1)?bits(1):h.cplinu[b-1]!);}else h.cplinu=new Array<number>(blocks).fill(0);
 const fbw=[2,1,2,3,3,4,4,5][h.acmod]!;
 if(!h.expstre){for(let ch=h.cplinu.some(Boolean)?0:1;ch<=fbw;ch++)h.frameStrategies.push(bits(5));}
 else for(let b=0;b<blocks;b++){const row:number[]=[];for(let ch=h.cplinu[b]?0:1;ch<=fbw;ch++)row.push(bits(2));h.blockStrategies.push(row);}
 if(h.lfeon)for(let b=0;b<blocks;b++)bits(1);
 if(blocks===6)for(let ch=1;ch<=fbw;ch++)h.converter.push(bits(5));
 return h;
}

describe('eac3 encoder (eac3enc.c on the AC-3 encoder)',()=>{
 it('plans block counts, frame sizes and the table code like an independent restatement of validate_options',()=>{
  let planned=0,refused=0;
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)for(const sampleRate of AC3_ENCODER_SAMPLE_RATES)for(const bitRate of [0n,1n,511n,512n,1000n,32000n,35999n,36001n,100000n,192000n,333333n,640000n,940800n,1024000n,1024001n,2000000n,3072001n,4000000n,6144000n,6144001n,4294967296n]){
   const expected=naivePlan(popcount(mask)-((mask&8)?1:0),bitRate,sampleRate);
   if(typeof expected==='string'){expect(()=>planAc3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate,bitRate}),`${mask} ${sampleRate} ${bitRate}`).toThrow(expected);refused++;continue;}
   const plan=planAc3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate,bitRate});
   expect({numBlocks:plan.numBlocks,frameSizeMin:plan.frameSizeMin,frameSizeCode:plan.frameSizeCode,bitRate:plan.bitRate},`${mask} ${sampleRate} ${bitRate}`).toEqual(expected);
   expect([plan.eac3,plan.bitstreamId,plan.frameSamples,[1,2,3,6][plan.numBlksCode]]).toEqual([true,16,256*plan.numBlocks,plan.numBlocks]);
   // The AC-3 mix levels are neither validated nor written: no warnings even for an invalid level.
   expect(plan.warnings).toEqual([]);
   planned++;
  }
  expect({planned,refused}).toEqual({planned:16*3*21-refused,refused:16*3*4});
  expect(planAc3Encoder({arithmetic:'float',eac3:true,channelMask:0x37,sampleRate:48000,bitRate:0n,centerMixLevel:0.3}).warnings).toEqual([]);
  // The info metadata is written for dsur_mode on stereo only.
  expect(planAc3Encoder({arithmetic:'float',eac3:true,channelMask:3,sampleRate:48000,bitRate:0n,dolbySurroundMode:2}).eac3InfoMetadata).toBe(true);
  expect(planAc3Encoder({arithmetic:'float',eac3:true,channelMask:3,sampleRate:48000,bitRate:0n}).eac3InfoMetadata).toBe(false);
  expect(planAc3Encoder({arithmetic:'float',eac3:true,channelMask:0x3f,sampleRate:48000,bitRate:0n,dolbySurroundMode:2}).eac3InfoMetadata).toBe(false);
  expect(()=>planAc3Encoder({arithmetic:'fixed',eac3:true,channelMask:3,sampleRate:48000,bitRate:0n})).toThrow(Ac3EncodeError);
  // AC-3 plans are unchanged: six blocks, bsid 8.
  const ac3=planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:48000,bitRate:5000000n});
  expect([ac3.eac3,ac3.bitstreamId,ac3.numBlocks,ac3.frameSamples,ac3.bitRate]).toEqual([false,8,6,1536,640000]);
 });
 it('alternates frame sizes at every rate so the running bit count tracks the bit rate',()=>{
  for(const [sampleRate,bitRate] of [[48000,192000],[48000,200001],[44100,96000],[44100,1234567],[32000,33333],[48000,5999999]] as const){
   const plan=planAc3Encoder({arithmetic:'float',eac3:true,channelMask:3,sampleRate,bitRate:BigInt(bitRate)}),next=ac3FrameSizer(plan);
   let bits=0,samples=0;
   for(let frame=1;frame<=3000;frame++){
    const size=next();expect([plan.frameSizeMin,plan.frameSizeMin+2]).toContain(size);bits+=size*8;samples+=plan.frameSamples;
    const nominal=samples*bitRate/sampleRate;
    expect(bits-nominal,`${sampleRate} ${bitRate} ${frame}`).toBeGreaterThan(-16-plan.frameSizeMin*8);expect(bits-nominal,`${sampleRate} ${bitRate} ${frame}`).toBeLessThan(16+plan.frameSizeMin*8);
   }
  }
 });
 it('writes frames the independent E-AC-3 decoder parses with a valid CRC, the header fields and close reconstruction',()=>{
  let frameSyntax=0,blockSyntax=0;
  for(const [mask,rate,bitRate] of [[3,48000,0n],[3,44100,300000n],[0x3f,48000,0n],[0x3f,32000,640000n],[4,44100,0n],[0x10b,48000,0n],[0x607,44100,0n],[3,48000,1500000n],[0x107,48000,2500000n],[0x3f,48000,5000000n]] as const){
   const encoder=new Ac3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:rate,bitRate}),plan=encoder.plan,frameSamples=plan.frameSamples;
   const channels=popcount(mask),frames=Math.ceil(18*1536/frameSamples),values=signal(frameSamples*frames,channels,mask+rate);
   const decoder=new Ac3Decoder({eac3:true}),decoded:Float32Array[][]=[];
   for(let frame=0;frame<frames;frame++){
    const packet=encoder.encodeFrame(planes(values,channels,frame,frameSamples)).slice();
    // E-AC-3 has a single CRC over everything after the sync word.
    expect(crc16Ansi(packet,2,packet.length)).toBe(0);
    const h=readFrameHeader(packet);
    expect([h.sync,h.strmtyp,h.substreamid,(h.frmsiz+1)*2,h.fscod,[1,2,3,6][h.numblkscod],h.acmod,h.lfeon,h.bsid,h.dialnorm,h.mixmdate,h.infomdate,h.ahte])
     .toEqual([0x0b77,0,0,packet.length,plan.srCode,plan.numBlocks,plan.channelMode,plan.lfeOn?1:0,16,31,0,0,0]);
    const header=parseAc3Header(new Ac3BitReader(packet,0,packet.length));
    expect(typeof header==='string'?header:[header.bitstreamId,header.frameSize,header.numBlocks,header.channelMode]).toEqual([16,packet.length,plan.numBlocks,plan.channelMode]);
    if(plan.numBlocks===6){
     // compute_exp_strategy makes every run of reused blocks start with a new set and gives a run of L blocks the
     // strategy exp_strategy_reuse_tab[L-1]; all 32 such compositions of six blocks are in Table E.1.3, and coupling is on
     // in every block or none, so six-block frames always use the frame syntax. The converter strategies repeat the
     // full-bandwidth channels' indices.
     expect(h.expstre,`${mask} ${frame}`).toBe(0);
     expect(h.converter).toEqual(h.frameStrategies.slice(h.frameStrategies.length-plan.fbwChannels));
     for(const index of h.frameStrategies)expect(FRAME_STRATEGIES[index]).toBeDefined();
     frameSyntax++;
    }else{
     // Fewer blocks: per-block strategies, each block of a channel new (D15 from exp_strategy_reuse_tab) or reused.
     for(const row of h.blockStrategies)for(const value of row)expect([0,1,2,3]).toContain(value);
     expect(h.blockStrategies[0]!.every(value=>value!==0)).toBe(true);
     blockSyntax++;
    }
    const result=decoder.decode(packet);
    expect(result.frame,`${mask} ${frame} ${JSON.stringify(result)}`).not.toBeNull();
    const out=result.frame!;expect(out.concealed).toBe(false);expect(out.sampleRate).toBe(rate);expect(out.channels).toBe(channels);expect(out.samples).toBe(frameSamples);
    decoded.push([...out.planes]);
   }
   // The LFE channel (native index popcount(mask & 7)) keeps only its lowest bins; it is left out.
   let signalPower=0,noise=0;
   for(let frame=2;frame<frames-1;frame++)for(let i=0;i<frameSamples;i++){
    const at=frame*frameSamples+i-256;
    for(let c=0;c<channels;c++){if(mask&8&&c===popcount(mask&7))continue;const x=values[at*channels+c]!,y=decoded[frame]![c]![i]!;signalPower+=x*x;noise+=(x-y)*(x-y);}
   }
   expect(10*Math.log10(signalPower/noise),`${mask} ${rate} ${bitRate}`).toBeGreaterThan(18);
  }
  expect(frameSyntax).toBeGreaterThan(0);expect(blockSyntax).toBeGreaterThan(0);
 });
 it('writes the dsur_mode info metadata on stereo',()=>{
  const encoder=new Ac3Encoder({arithmetic:'float',eac3:true,channelMask:3,sampleRate:48000,bitRate:0n,dolbySurroundMode:2});
  const h=readFrameHeader(encoder.encodeFrame(planes(signal(1536,2,5),2,0,1536)));
  expect([h.infomdate,h.dsurmod]).toEqual([1,2]);
 });
 it('knows when cbr_bit_allocation cannot fail, and fails only where the bound allows it',()=>{
  let mayFail=0,failed=0;
  for(const mask of [4,3,0x3f,0x107])for(const bitRate of [512n,4000n,16000n,24000n,32000n,48000n,64000n,640000n,1100000n]){
   let plan;try{plan=planAc3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:48000,bitRate});}catch{continue;}
   const may=ac3BitAllocationMayFail(plan);if(may)mayFail++;
   const channels=popcount(mask),values=new Float64Array(plan.frameSamples*4*channels);let state=mask+Number(bitRate);
   for(let i=0;i<values.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;values[i]=(state/4294967296)*2-1;}
   const encoder=new Ac3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:48000,bitRate});
   try{for(let frame=0;frame<4;frame++)encoder.encodeFrame(planes(values,channels,frame,plan.frameSamples));}
   catch(error){expect(error).toBeInstanceOf(Ac3EncodeError);expect((error as Ac3EncodeError).code).toBe('bit-allocation');expect(may,`${mask} ${bitRate}`).toBe(true);failed++;}
  }
  expect(failed).toBeGreaterThan(0);expect(mayFail).toBeGreaterThanOrEqual(failed);
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)expect(ac3BitAllocationMayFail(planAc3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:44100,bitRate:0n})),String(mask)).toBe(false);
 });
 it('builds the dec3 box like an independent restatement of ETSI TS 102 366 F.6',()=>{
  for(const [mask,rate,bitRate] of [[3,48000,192000n],[0x3f,44100,448000n],[4,32000,2000000n],[0xb,48000,5000000n]] as const){
   const plan=planAc3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:rate,bitRate}),next=ac3FrameSizer(plan),sizes=Array.from({length:40},next);
   const kbps=Math.max(...sizes.map(size=>Math.floor(size*8*rate/plan.frameSamples/1000)));
   const fields=kbps.toString(2).padStart(13,'0')+'000'+plan.srCode.toString(2).padStart(2,'0')+'10000'+'0'+'0'+'000'+plan.channelMode.toString(2).padStart(3,'0')+(plan.lfeOn?'1':'0')+'000'+'0000'+'0';
   const payload=Array.from({length:5},(_,i)=>parseInt(fields.slice(8*i,8*i+8),2));
   expect(Array.from(eac3Dec3(plan,sizes))).toEqual([0,0,0,13,0x64,0x65,0x63,0x33,...payload]);
  }
 });
 it('routes and compiles eac3 requests: defaults, ignored AC-3 mix levels and refusals',()=>{
  const compile=(args:string[])=>compileAc3Request(parseArgv(['-i','/in.wav',...args]),'darwin-arm64');
  expect(compile(['-c:a','eac3','/o.eac3']).encoder).toEqual({arithmetic:'float',eac3:true,bitRate:0n,dialogueLevel:-31,dolbySurroundMode:-1,centerMixLevel:Math.fround(0.5946035575013605),surroundMixLevel:0.5,stereoRematrixing:true,channelCoupling:-1,cplStartBand:-1});
  expect(compile(['-c:a','eac3','-center_mixlev','abc','-surround_mixlev','9','-b:a','1.5M','/o.eac3']).encoder).toMatchObject({bitRate:1500000n,centerMixLevel:Math.fround(0.5946035575013605),surroundMixLevel:0.5});
  // The same values are AVOption errors for the AC-3 encoders.
  expect(()=>compile(['-c:a','ac3','-center_mixlev','abc','/o.ac3'])).toThrow('Unable to parse "center_mixlev" option value "abc"');
  expect([compile(['/o.eac3']).codec,compile(['/o.ec3']).format,compile(['-f','eac3','/o.bin']).codec,compile(['-c:a','eac3','-bitexact','/o.mka']).format,compile(['-c:a','eac3','/o.mp4']).format]).toEqual(['eac3','eac3','eac3','matroska','mp4']);
  for(const [args,message] of [[['-c:a','eac3','/o.mov'],/E-AC-3 output to "mov"/],[['-c:a','eac3','/o.ts'],/E-AC-3 output to "mpegts"/],[['-c:a','eac3','/o.m4a'],/E-AC-3 output to "ipod"/],[['-c:a','eac3','-copyright','1','/o.eac3'],/copyright/],[['-c:a','eac3','-dheadphone_mode','on','/o.eac3'],/dheadphone_mode/]] as const)
   expect(()=>compile([...args]),args.join(' ')).toThrow(message);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','/o.eac3']))).toBe(true);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','-c:a','eac3','/o.mp4']))).toBe(true);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.eac3','/o.eac3']))).toBe(false);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.eac3','-c:a','eac3','/o.eac3']))).toBe(false);
 });
});
