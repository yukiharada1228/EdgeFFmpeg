// Test-only E-AC-3 (bsid 16, independent substream 0) bitstream synthesizer, restated from ATSC A/52
// Annex E. It writes frames the Native encoder never emits -- adaptive hybrid transform (AHT) with vector and
// gain adaptive quantization, spectral extension (SPX) with attenuation, 1/2/3-block frames, per-block
// coupling strategies, frame (LUT) exponent strategies, frame/block SNR offset strategies, fast gain codes,
// transient pre-noise and block start information, converter fields, mixing/informational metadata and
// additional BSI -- with random mantissas, so the Native eac3 decoder and the port can be compared on them.
// Bit allocation uses the naive A/52 restatement in ac3-synth.ts only to know how many mantissa bits follow.
import {BitWriter,Rng,crc16,naiveBap} from './ac3-synth.js';
const fbwCount=[2,1,2,3,3,4,4,5];
/** A/52 Table E3.1: bit allocation pointer address to high-efficiency bap (hebap). */
const hebapTable=[0,1,2,3,4,5,6,7,8,8,8,8,9,9,9,10,10,10,10,11,11,11,11,12,12,12,12,13,13,13,13,14,14,14,14,15,15,15,15,16,16,16,16,17,17,17,17,18,18,18,18,18,18,18,18,19,19,19,19,19,19,19,19,19];
/** A/52 Table E3.2/E3.3: mantissa bits per hebap (VQ index bits below 8, quantizer bits from 8). */
const hebapBits=[0,2,3,4,5,7,8,9,3,4,5,6,7,8,9,10,11,12,14,16];
const quantBits=[0,0,0,3,0,4,5,6,7,8,9,10,11,12,14,16];
/** A/52 Table E2.14 frame exponent strategy combinations (0 reuse, 1 D15, 2 D25, 3 D45). */
const frameExpStrategies=[[1,0,0,0,0,0],[1,0,0,0,0,3],[1,0,0,0,2,0],[1,0,0,0,3,3],[2,0,0,2,0,0],[2,0,0,2,0,3],[2,0,0,3,2,0],[2,0,0,3,3,3],
  [2,0,1,0,0,0],[2,0,2,0,0,3],[2,0,2,0,2,0],[2,0,2,0,3,3],[2,0,3,2,0,0],[2,0,3,2,0,3],[2,0,3,3,2,0],[2,0,3,3,3,3],
  [3,1,0,0,0,0],[3,1,0,0,0,3],[3,2,0,0,2,0],[3,2,0,0,3,3],[3,2,0,2,0,0],[3,2,0,2,0,3],[3,2,0,3,2,0],[3,2,0,3,3,3],
  [3,3,1,0,0,0],[3,3,2,0,0,3],[3,3,2,0,2,0],[3,3,2,0,3,3],[3,3,3,2,0,0],[3,3,3,2,0,3],[3,3,3,3,2,0],[3,3,3,3,3,3]];
const defaultCplStruct=[0,0,0,0,0,0,0,0,1,0,1,1,0,1,1,1,1,1],defaultSpxStruct=[0,0,0,0,0,0,0,0,1,0,1,0,1,0,1,0,1];
export interface Eac3SynthOptions {
  readonly seed:number;readonly frames:number;readonly acmod:number;readonly lfeon:0|1;
  readonly fscod?:0|1|2|3;readonly numblkscod?:0|1|2|3;
  /** Frame size in 16-bit words (frmsiz + 1); by default 80 words per block and channel, within 64..2048. */
  readonly frameWords?:number;
  readonly blockSwitch?:'off'|'none'|'all'|'mixed';readonly dither?:'default'|'on'|'off'|'mixed';
  readonly dynrng?:boolean;readonly coupling?:boolean;readonly cplPerBlock?:boolean;
  readonly spx?:boolean;readonly spxAtten?:boolean;readonly aht?:boolean;readonly gaq?:0|1|2|3|'random';
  readonly expLut?:boolean;readonly reuse?:boolean;readonly snrStrategy?:0|1|2;readonly fastGain?:boolean;readonly bitAlloc?:boolean;
  readonly dba?:boolean;readonly skip?:boolean;readonly transient?:boolean;readonly blockStart?:boolean;readonly converter?:boolean;
  readonly metadata?:boolean;readonly atmos?:boolean;
  /** Frames (by index) whose block 1 signals enhanced coupling (ecplinu), which Native conceals. */
  readonly enhancedCoupling?:readonly number[];
  /** Append a dependent substream frame (chanmap present) to every independent frame: with the same or a different block count. */
  readonly dependent?:'compatible'|'incompatible';
  readonly loudness?:number;
}
interface Ch {exps:number[];start:number;end:number;bap:Uint8Array}
/** Decoder state that survives frame boundaries and that later frames may read: band structures, SNR offsets and
 * fast gains of channels not refreshed in block 0, and delta bit allocation modes/segments. */
interface Persist {cplStruct:number[];spxStruct:number[];snr:number[];fgain:number[];dba:{mode:number;segs:{offset:number;length:number;value:number}[]}[];dbaSent:boolean[]}
/** Frames concatenated; each frame's crc2 makes the CRC over bytes 2..end zero. */
export function synthesizeEac3(o:Eac3SynthOptions):Uint8Array{
  const rng=new Rng(o.seed),numblkscod=o.fscod===3?3:o.numblkscod??3,blocks=[1,2,3,6][numblkscod]!;
  const words=o.frameWords??Math.min(2048,Math.max(64,blocks*160*(fbwCount[o.acmod]!+o.lfeon)/2|0)),bytes=words*2;
  let persist:Persist={cplStruct:new Array(18).fill(0),spxStruct:new Array(17).fill(0),snr:new Array(8).fill(0),fgain:new Array(8).fill(0),dba:Array.from({length:8},()=>({mode:0,segs:[]})),dbaSent:[]};
  const out:Uint8Array[]=[];
  for(let f=0;f<o.frames;f++){
    let snrBase=28+rng.int(16);
    for(let attempt=0;;attempt++){
      const saved=structuredClone(persist);
      const frame=synthFrame(rng,o,{f,blocks,numblkscod,bytes,snrBase,persist});
      if(frame.bits<=bytes*8-16){out.push(seal(frame.data,bytes));break;}
      persist=saved;
      snrBase=Math.max(0,snrBase-4);if(attempt>40)throw new Error('E-AC-3 synthesis cannot fit the frame');
    }
    if(o.dependent){
      const depBlocks=o.dependent==='compatible'?blocks:blocks===6?3:6;
      out.push(seal(dependentHeader(rng,o,depBlocks,96),192));
    }
  }
  const total=new Uint8Array(out.reduce((n,b)=>n+b.length,0));let at=0;for(const b of out){total.set(b,at);at+=b.length;}return total;
}
function seal(data:Uint8Array,bytes:number):Uint8Array{
  const frame=new Uint8Array(bytes);frame.set(data.subarray(0,Math.min(data.length,bytes-2)));
  const crc=crc16(frame,2,bytes-2);frame[bytes-2]=crc>>8;frame[bytes-1]=crc&255;return frame;
}
/** A dependent frame (strmtyp 1): a valid header with a custom channel map; its audio blocks are never decoded here. */
function dependentHeader(rng:Rng,o:Eac3SynthOptions,blocks:number,words:number):Uint8Array{
  const w=new BitWriter();
  w.put(0x0b77,16);w.put(1,2);w.put(0,3);w.put(words-1,11);w.put(o.fscod===3?0:o.fscod??0,2);w.put([1,2,3,6].indexOf(blocks),2);w.put(2,3);w.put(0,1);w.put(16,5);
  w.put(rng.int(32),5);w.put(0,1);w.put(1,1);w.put(0x0600,16);// Lrs/Rrs
  w.put(0,1);w.put(0,1);w.put(0,1);
  for(let k=0;k<64;k++)w.put(rng.int(256),8);
  return w.finish();
}
function synthFrame(rng:Rng,o:Eac3SynthOptions,c:{f:number;blocks:number;numblkscod:number;bytes:number;snrBase:number;persist:Persist}):{data:Uint8Array;bits:number}{
  const w=new BitWriter(),{acmod,lfeon}=o,nfchans=fbwCount[acmod]!,channels=nfchans+lfeon,lfe=lfeon?nfchans+1:-1,blocks=c.blocks;
  const fscod=o.fscod??0,srCode=fscod===3?0:fscod,dual=acmod===0,stereo=acmod===2,meta=!!o.metadata;
  // Syncinfo and BSI.
  w.put(0x0b77,16);w.put(0,2);w.put(0,3);w.put(c.bytes/2-1,11);w.put(fscod,2);w.put(fscod===3?0:c.numblkscod,2);w.put(acmod,3);w.put(lfeon,1);w.put(16,5);
  for(let i=0;i<(dual?2:1);i++){w.put(rng.int(32),5);const compre=meta&&rng.chance(0.5);w.put(compre?1:0,1);if(compre)w.put(rng.int(256),8);}
  const mixmdate=meta&&rng.chance(0.7);w.put(mixmdate?1:0,1);
  if(mixmdate){
    if(acmod>2){w.put(rng.int(4),2);if(acmod&1){w.put(rng.int(8),3);w.put(rng.int(8),3);}if(acmod&4){w.put(rng.int(8),3);w.put(rng.int(8),3);}}
    if(lfeon){const e=rng.chance(0.5);w.put(e?1:0,1);if(e)w.put(rng.int(32),5);}
    for(let i=0;i<(dual?2:1);i++){const e=rng.chance(0.5);w.put(e?1:0,1);if(e)w.put(rng.int(64),6);}
    {const e=rng.chance(0.5);w.put(e?1:0,1);if(e)w.put(rng.int(64),6);}
    const mixdef=rng.int(4);w.put(mixdef,2);
    if(mixdef===1)w.put(rng.int(32),5);else if(mixdef===2)w.put(rng.int(4096),12);else if(mixdef===3){const l=rng.int(4);w.put(l,5);for(let k=0;k<(l+2)*8;k++)w.put(rng.int(2),1);}
    if(acmod<2)for(let i=0;i<(dual?2:1);i++){const e=rng.chance(0.5);w.put(e?1:0,1);if(e){w.put(rng.int(256),8);w.put(rng.int(64),6);}}
    const cfg=rng.chance(0.5);w.put(cfg?1:0,1);
    if(cfg)for(let b=0;b<blocks;b++){const e=blocks===1||rng.chance(0.5);if(blocks!==1)w.put(e?1:0,1);if(e)w.put(rng.int(32),5);}
  }
  const infomdate=meta&&rng.chance(0.7);w.put(infomdate?1:0,1);
  if(infomdate){
    w.put(rng.int(8),3);w.put(rng.int(4),2);
    if(stereo){w.put(rng.int(4),2);w.put(rng.int(4),2);}
    if(acmod>=6)w.put(rng.int(4),2);
    for(let i=0;i<(dual?2:1);i++){const e=rng.chance(0.5);w.put(e?1:0,1);if(e)w.put(rng.int(256),8);}
    if(fscod!==3)w.put(rng.int(2),1);
  }
  if(blocks!==6)w.put(rng.int(2),1);// convsync
  const addbsie=meta&&rng.chance(0.4)||!!o.atmos;w.put(addbsie?1:0,1);
  if(addbsie){
    const typeA=o.atmos?1:0,extra=rng.int(3),addbsil=extra+(typeA?1:0);w.put(addbsil,6);
    w.put(rng.int(128),7);w.put(typeA,1);if(typeA)w.put(rng.int(256),8);
    for(let k=0;k<extra;k++)w.put(rng.int(256),8);
  }
  // Audio frame.
  const six=blocks===6,expLut=six&&!!o.expLut,ahte=six&&!!o.aht;
  if(six){w.put(expLut?0:1,1);w.put(ahte?1:0,1);}
  const snrStrategy=o.snrStrategy??1,transient=!!o.transient,blkswe=o.blockSwitch!=='off'&&o.blockSwitch!==undefined,dithflage=o.dither!==undefined&&o.dither!=='default';
  const bamode=o.bitAlloc!==false,fgaincode=!!o.fastGain,dbaflde=!!o.dba,skipflde=!!o.skip,spxattene=!!o.spxAtten;
  w.put(snrStrategy,2);w.put(transient?1:0,1);w.put(blkswe?1:0,1);w.put(dithflage?1:0,1);w.put(bamode?1:0,1);w.put(fgaincode?1:0,1);w.put(dbaflde?1:0,1);w.put(skipflde?1:0,1);w.put(spxattene?1:0,1);
  // Coupling strategy per block (a LUT exponent strategy or AHT keeps a single strategy in block 0).
  const cplstre:boolean[]=[],cplinu:number[]=[];let ncplblks=0;
  if(acmod>1){
    for(let b=0;b<blocks;b++){
      const ecpl=b===1&&(o.enhancedCoupling??[]).includes(c.f);
      cplstre[b]=b===0||ecpl||(!!o.cplPerBlock&&!expLut&&!ahte&&rng.chance(0.4));
      if(b>0)w.put(cplstre[b]?1:0,1);
      cplinu[b]=ecpl?1:cplstre[b]?(o.coupling&&rng.chance(0.8)?1:0):cplinu[b-1]!;
      if(cplstre[b])w.put(cplinu[b]!,1);
      ncplblks+=cplinu[b]!;
    }
  }else for(let b=0;b<blocks;b++){cplstre[b]=false;cplinu[b]=0;}
  // Exponent strategies [blk][ch], ch 0 = coupling.
  const es:number[][]=Array.from({length:blocks},()=>new Array(8).fill(0));
  // SPX strategy blocks are chosen up front: new exponents are forced where the SPX or coupling strategy changes.
  const spxstre:boolean[]=[];for(let b=0;b<blocks;b++)spxstre[b]=b===0||(!!o.spx&&!expLut&&!ahte&&rng.chance(0.25));
  if(expLut){
    for(let ch=acmod>1&&ncplblks?0:1;ch<=nfchans;ch++){
      const pick=rng.int(32);w.put(pick,5);for(let b=0;b<6;b++)es[b]![ch]=frameExpStrategies[pick]![b]!;
    }
  }else{
    for(let b=0;b<blocks;b++)for(let ch=cplinu[b]?0:1;ch<=nfchans;ch++){
      const forced=b===0||cplstre[b]&&b>0||spxstre[b]&&b>0,reuse=!forced&&(!!o.reuse||ahte)&&rng.chance(ahte?0.9:0.5);
      es[b]![ch]=reuse?0:1+rng.int(3);w.put(es[b]![ch]!,2);
    }
  }
  if(lfeon)for(let b=0;b<blocks;b++){es[b]![lfe]=b===0?1:(o.reuse||ahte)&&rng.chance(0.8)?0:1;w.put(es[b]![lfe]!,1);}
  if(six||(o.converter&&rng.chance(0.5))){
    if(!six)w.put(1,1);
    for(let ch=1;ch<=nfchans;ch++)w.put(rng.int(32),5);
  }else w.put(0,1);
  const aht=new Array(8).fill(0);
  if(ahte){
    for(let ch=ncplblks!==6?1:0;ch<=channels;ch++){
      let ok=true;for(let b=1;b<6;b++)if(es[b]![ch]!==0||(ch===0&&cplstre[b])){ok=false;break;}
      if(ok){aht[ch]=rng.chance(0.75)?1:0;w.put(aht[ch],1);}
    }
  }
  const {snr,fgain}=c.persist;
  const csnrPick=()=>Math.min(63,c.snrBase+rng.int(4));
  if(snrStrategy===0){const cs=csnrPick(),fs=rng.int(16);w.put(cs,6);w.put(fs,4);snr.fill(((cs-15)<<4)+fs<<2);}
  if(transient)for(let ch=1;ch<=nfchans;ch++){const e=rng.chance(0.5);w.put(e?1:0,1);if(e){w.put(rng.int(1024),10);w.put(rng.int(256),8);}}
  const spxatten=new Array(8).fill(-1);
  if(spxattene)for(let ch=1;ch<=nfchans;ch++){const e=rng.chance(0.7);w.put(e?1:0,1);if(e){spxatten[ch]=rng.int(32);w.put(spxatten[ch],5);}}
  if(blocks>1){
    const e=!!o.blockStart;w.put(e?1:0,1);
    if(e){const n=(blocks-1)*(4+(31-Math.clz32(c.bytes-2)));for(let k=0;k<n;k++)w.put(rng.int(2),1);}
  }
  // Audio blocks.
  const ch:Ch[]=Array.from({length:channels+1},()=>({exps:new Array(256).fill(0),start:0,end:0,bap:new Uint8Array(256)}));
  const chincpl=new Array(8).fill(0),firstCplCoords=new Array(8).fill(1),firstSpxCoords=new Array(8).fill(1);
  let firstCplLeak=true,cplbegf=0,cplEndBin=0,nCplBands=0,phsflginu=0,cplfleak=0,cplsleak=0;
  let spxinu=0,spxSrc=0,nSpxBands=0,spxSizes:number[]=[];const chinspx=new Array(8).fill(0);
  const alloc={sdecay:0x13,fdecay:0x53,sgain:0x4d8,dbknee:0x900,floor:-2048};
  const {dba,dbaSent}=c.persist;
  const sr={srCode,srShift:0};
  const bandStructure=(b:number,struct:number[],defaults:readonly number[],start:number,end:number):number[]=>{
    const n=end-start;if(b===0)for(let k=0;k<defaults.length;k++)struct[k]=defaults[k]!;
    const e=b===0&&rng.chance(0.3)?0:1;w.put(e,1);
    if(e)for(let s=0;s<n-1;s++){struct[start+1+s]=rng.int(2);w.put(struct[start+1+s]!,1);}
    const sizes=[12];for(let s=1;s<n;s++){if(struct[start+s])sizes[sizes.length-1]!+=12;else sizes.push(12);}
    return sizes;
  };
  for(let b=0;b<blocks;b++){
    if(blkswe)for(let k=1;k<=nfchans;k++){const m=o.blockSwitch;w.put(m==='all'?1:m==='mixed'?rng.int(2):0,1);}
    const ditherFlags=new Array(8).fill(1);
    if(dithflage)for(let k=1;k<=nfchans;k++){const m=o.dither;ditherFlags[k]=m==='on'?1:m==='mixed'?rng.int(2):0;w.put(ditherFlags[k],1);}
    for(let i=0;i<(dual?2:1);i++){const e=!!o.dynrng&&rng.chance(0.6);w.put(e?1:0,1);if(e)w.put(rng.int(256),8);}
    // Spectral extension strategy and coordinates.
    if(b>0)w.put(spxstre[b]?1:0,1);
    if(spxstre[b]){
      spxinu=o.spx&&rng.chance(0.85)?1:0;w.put(spxinu,1);
      if(spxinu){
        if(acmod===1)chinspx[1]=1;else{let any=false;for(let k=1;k<=nfchans;k++){chinspx[k]=rng.chance(0.75)?1:0;any||=!!chinspx[k];}if(!any)chinspx[1]=1;for(let k=1;k<=nfchans;k++)w.put(chinspx[k],1);}
        const strtf=rng.int(4);let begf=0,endf=0,beginSub=0,endSub=0;
        for(;;){begf=rng.int(8);endf=rng.int(8);beginSub=begf+2;if(beginSub>7)beginSub+=beginSub-7;endSub=endf+5;if(endSub>7)endSub+=endSub-7;if(beginSub<endSub&&strtf*12+25<beginSub*12+25)break;}
        w.put(strtf,2);w.put(begf,3);w.put(endf,3);
        spxSrc=beginSub*12+25;
        spxSizes=bandStructure(b,c.persist.spxStruct,defaultSpxStruct,beginSub,endSub);nSpxBands=spxSizes.length;
      }else chinspx.fill(0);
    }
    if(!spxinu){chinspx.fill(0);firstSpxCoords.fill(1);}
    if(spxinu)for(let k=1;k<=nfchans;k++){
      if(chinspx[k]){
        const e=firstSpxCoords[k]||rng.chance(0.5);if(!firstSpxCoords[k])w.put(e?1:0,1);
        if(e){firstSpxCoords[k]=0;w.put(rng.int(32),5);w.put(rng.int(4),2);for(let s=0;s<nSpxBands;s++){w.put(rng.int(16),4);w.put(rng.int(4),2);}}
      }else firstSpxCoords[k]=1;
    }
    // Coupling strategy.
    if(cplstre[b]){
      if(cplinu[b]){
        const ecpl=b===1&&(o.enhancedCoupling??[]).includes(c.f);w.put(ecpl?1:0,1);
        if(ecpl){for(let k=0;k<256;k++)w.put(rng.int(256),8);return {data:w.finish(),bits:w.length};}
        if(stereo){chincpl[1]=1;chincpl[2]=1;}else{let any=false;for(let k=1;k<=nfchans;k++){chincpl[k]=rng.chance(0.7)?1:0;any||=!!chincpl[k];}if(!any)chincpl[1]=1;for(let k=1;k<=nfchans;k++)w.put(chincpl[k],1);}
        if(stereo){phsflginu=rng.int(2);w.put(phsflginu,1);}
        let endSub:number;
        // The coupling start band stays at or below 44 (bin 121) so the DBA segments fit the 50 bands.
        if(spxinu){endSub=(spxSrc-37)/12;cplbegf=rng.int(Math.min(endSub,8));w.put(cplbegf,4);}
        else{cplbegf=rng.int(8);const cplendf=Math.min(15,cplbegf+rng.int(8));w.put(cplbegf,4);w.put(cplendf,4);endSub=cplendf+3;}
        cplEndBin=endSub*12+37;
        nCplBands=bandStructure(b,c.persist.cplStruct,defaultCplStruct,cplbegf,endSub).length;
      }else{for(let k=1;k<=nfchans;k++){chincpl[k]=0;firstCplCoords[k]=1;}firstCplLeak=true;phsflginu=0;}
    }
    if(cplinu[b]){
      let any=false;
      for(let k=1;k<=nfchans;k++){
        if(chincpl[k]){
          const e=firstCplCoords[k]||cplstre[b]||rng.chance(0.5);if(!firstCplCoords[k])w.put(e?1:0,1);
          if(e){firstCplCoords[k]=0;any=true;w.put(rng.int(4),2);for(let s=0;s<nCplBands;s++){w.put(rng.int(16),4);w.put(rng.int(16),4);}}
        }else firstCplCoords[k]=1;
      }
      if(stereo&&any)for(let s=0;s<nCplBands;s++)if(phsflginu)w.put(rng.int(2),1);
    }
    if(stereo){
      const e=b===0||rng.chance(0.4);if(b>0)w.put(e?1:0,1);
      if(e){let n=4;if(cplinu[b]&&cplbegf*12+37<=61)n-=1+(cplbegf===0?1:0);else if(spxinu&&spxSrc<=61)n--;for(let s=0;s<n;s++)w.put(rng.int(2),1);}
    }
    // Bandwidth and exponents.
    for(let k=1;k<=nfchans;k++)if(es[b]![k]){
      if(chincpl[k])ch[k]!.end=cplbegf*12+37;
      else if(chinspx[k])ch[k]!.end=spxSrc;
      else{const bw=rng.int(61);w.put(bw,6);ch[k]!.end=bw*3+73;}
      ch[k]!.start=0;
    }
    if(cplinu[b]){ch[0]!.start=cplbegf*12+37;ch[0]!.end=cplEndBin;}
    if(lfeon){ch[lfe]!.start=0;ch[lfe]!.end=7;}
    const writeExps=(state:Ch,strategy:number,ngrps:number,absexp:number,first:number,isCpl:boolean)=>{
      const lo=Math.max(0,(o.loudness??4)-4);w.put(absexp,4);let prev=isCpl?absexp<<1:absexp;const size=strategy===3?4:strategy;let bin=first;
      for(let g=0;g<ngrps;g++){
        const d:number[]=[];for(let k=0;k<3;k++){let delta=rng.int(5)-2;if(prev+delta>24||prev+delta<lo)delta=prev+delta>24?-Math.min(2,prev-lo):Math.min(2,24-prev);prev+=delta;d.push(delta+2);for(let r=0;r<size;r++)state.exps[bin++]=prev;}
        w.put((d[0]!*5+d[1]!)*5+d[2]!,7);
      }
    };
    if(cplinu[b]&&es[b]![0]){const size=3<<(es[b]![0]!-1);writeExps(ch[0]!,es[b]![0]!,Math.trunc((ch[0]!.end-ch[0]!.start)/size),Math.min(12,rng.int(13)),ch[0]!.start,true);}
    for(let k=1;k<=nfchans;k++)if(es[b]![k]){const size=3<<(es[b]![k]!-1),abs=Math.max(o.loudness??4,rng.int(16));ch[k]!.exps[0]=abs;writeExps(ch[k]!,es[b]![k]!,Math.trunc((ch[k]!.end+size-4)/size),abs,1,false);w.put(rng.int(4),2);}
    if(lfeon&&es[b]![lfe]){const abs=Math.max(o.loudness??4,rng.int(16));ch[lfe]!.exps[0]=abs;writeExps(ch[lfe]!,1,2,abs,1,false);}
    // Bit allocation parameters.
    if(bamode){
      const baie=b===0||rng.chance(0.3);w.put(baie?1:0,1);
      if(baie){const s=rng.int(4),fd=rng.int(4),sg=rng.int(4),db=rng.int(4),fl=rng.int(7);w.put(s,2);w.put(fd,2);w.put(sg,2);w.put(db,2);w.put(fl,3);
        alloc.sdecay=[0x0f,0x11,0x13,0x15][s]!;alloc.fdecay=[0x3f,0x53,0x67,0x7b][fd]!;alloc.sgain=[0x540,0x4d8,0x478,0x410][sg]!;alloc.dbknee=[0,0x700,0x900,0xb00][db]!;alloc.floor=[0x2f0,0x2b0,0x270,0x230,0x1f0,0x170,0x0f0][fl]!;}
    }
    const first=cplinu[b]?0:1;
    if(b===0&&snrStrategy){
      w.put(1,1);const cs=csnrPick();w.put(cs,6);let value=0;
      for(let k=first;k<=channels;k++){if(k===first||snrStrategy===2){value=((cs-15)<<4)+rng.int(16)<<2;w.put((value>>2)-((cs-15)<<4),4);}snr[k]=value;}
    }
    if(fgaincode){
      const e=b===0||rng.chance(0.4);w.put(e?1:0,1);
      if(e)for(let k=first;k<=channels;k++){const g=rng.int(8);w.put(g,3);fgain[k]=(g+1)*0x80;}
      else if(b===0)for(let k=first;k<=channels;k++)fgain[k]=0x280;
    }else if(b===0)for(let k=first;k<=channels;k++)fgain[k]=0x280;
    {const e=!!o.converter&&rng.chance(0.5);w.put(e?1:0,1);if(e)w.put(rng.int(1024),10);}
    if(cplinu[b]){
      const e=firstCplLeak||rng.chance(0.3);if(!firstCplLeak)w.put(e?1:0,1);
      if(e){cplfleak=rng.int(8);cplsleak=rng.int(8);w.put(cplfleak,3);w.put(cplsleak,3);}
      firstCplLeak=false;
    }
    const dbaChannels=[...(cplinu[b]?[0]:[]),...Array.from({length:nfchans},(_,k)=>k+1)];
    const deltbaie=dbaflde&&rng.chance(0.6);if(dbaflde)w.put(deltbaie?1:0,1);
    if(deltbaie){
      for(const k of dbaChannels){const mode=rng.int(3);dba[k]!.mode=b===0?1:mode===0&&!dbaSent[k]?1:mode;if(dba[k]!.mode===1)dbaSent[k]=true;w.put(dba[k]!.mode,2);}
      for(const k of dbaChannels)if(dba[k]!.mode===1){
        const nseg=1+rng.int(8);w.put(nseg-1,3);dba[k]!.segs=[];let band=k===0?44:0;
        for(let s=0;s<nseg;s++){const off=rng.int(Math.min(5,49-band)+1);band+=off;const len=rng.int(Math.min(5,49-band)+1);band+=len;const value=rng.int(8);dba[k]!.segs.push({offset:off,length:len,value});w.put(off,5);w.put(len,4);w.put(value,3);}
      }
    }else if(b===0)for(let k=0;k<8;k++)dba[k]!.mode=2;// DBA_NONE keeps the segments a later REUSE may pick up
    for(const k of [...(cplinu[b]?[0]:[]),...Array.from({length:channels},(_,i)=>i+1)]){
      const st=ch[k]!;if(st.end<=st.start){st.bap.fill(0);continue;}
      st.bap=naiveBap(st.exps,st.start,st.end,{srCode:sr.srCode,srShift:sr.srShift,sdecay:alloc.sdecay,fdecay:alloc.fdecay,sgain:alloc.sgain,dbknee:alloc.dbknee,floor:alloc.floor,fgain:fgain[k]!,snroffset:snr[k]!,cplfleak,cplsleak,isLfe:k===lfe,dba:k===lfe?{mode:2,segs:[]}:dba[k]!},aht[k]?hebapTable:undefined);
    }
    if(skipflde){const e=rng.chance(0.4);w.put(e?1:0,1);if(e){const l=rng.int(12);w.put(l,9);for(let k=0;k<l;k++)w.put(rng.int(256),8);}}
    // Mantissas: AHT channels carry all six blocks in block 0.
    const groups={b1:0,b2:0,b4:0};let gotCpl=false;
    const mant=(k:number)=>{
      const st=ch[k]!;
      if(aht[k]){if(b===0)ahtMantissas(w,rng,st,o.gaq??'random');return;}
      for(let bin=st.start;bin<st.end;bin++){const bp=st.bap[bin]!;
        if(bp===1){if(groups.b1)groups.b1--;else{w.put(rng.int(27),5);groups.b1=2;}}
        else if(bp===2){if(groups.b2)groups.b2--;else{w.put(rng.int(125),7);groups.b2=2;}}
        else if(bp===4){if(groups.b4)groups.b4=0;else{w.put(rng.int(121),7);groups.b4=1;}}
        else if(bp)w.put(rng.int(1<<quantBits[bp]!),quantBits[bp]!);}
    };
    for(let k=1;k<=channels;k++){mant(k);if(chincpl[k]&&cplinu[b]&&!gotCpl){mant(0);gotCpl=true;}}
  }
  return {data:w.finish(),bits:w.length};
}
/** AHT mantissas of one channel: gain adaptive quantization mode and gains, then per bin the VQ index or six GAQ mantissas. */
function ahtMantissas(w:BitWriter,rng:Rng,st:Ch,gaq:0|1|2|3|'random'){
  const mode=gaq==='random'?rng.int(4):gaq,endBap=mode<2?12:17,gains:number[]=[];w.put(mode,2);
  if(mode===1||mode===2){for(let bin=st.start;bin<st.end;bin++)if(st.bap[bin]!>7&&st.bap[bin]!<endBap){const g=rng.int(2);w.put(g,1);gains.push(g<<(mode-1));}}
  else if(mode===3){
    let gc=2;
    for(let bin=st.start;bin<st.end;bin++)if(st.bap[bin]!>7&&st.bap[bin]!<17){
      if(gc++===2){const code=rng.chance(0.05)?27+rng.int(5):rng.int(27),v=Math.min(26,code);w.put(code,5);gains.push(Math.floor(v/9),Math.floor(v%9/3),v%3);gc=0;}
    }
  }
  let gs=0;
  for(let bin=st.start;bin<st.end;bin++){
    const hebap=st.bap[bin]!,bits=hebapBits[hebap]!;
    if(!hebap)continue;
    if(hebap<8){w.put(rng.int(1<<bits),bits);continue;}
    const logGain=mode!==0&&hebap<endBap?gains[gs++]!:0,gbits=bits-logGain;
    for(let blk=0;blk<6;blk++){
      // Occasionally the escape value (the most negative code) that announces a large mantissa.
      const escape=logGain>0&&rng.chance(0.15),value=escape?1<<(gbits-1):rng.int(1<<gbits);
      w.put(value,gbits);
      if(logGain&&value===1<<(gbits-1)){const mbits=bits-(2-logGain);w.put(rng.int(1<<mbits),mbits);}
    }
  }
}
