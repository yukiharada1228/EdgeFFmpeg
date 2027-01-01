// Test-only AC-3 (bsid <= 10) bitstream synthesizer. It writes syntactically valid
// frames with randomly chosen syntax features -- block switching, dither flags,
// dynamic range words, coupling (band structure, coordinates, phase flags),
// rematrixing, exponent strategies/reuse, delta bit allocation, skip fields,
// alternate bitstream syntax (bsid 6) and reduced sample rates (bsid 9/10) --
// so the Native decoder and the port can be compared on features the Native
// encoder never emits. Bit allocation here is an independent, naive
// restatement of A/52 section 7.2 (and ffmpeg's int16 storage), used only to
// know how many mantissa bits follow.
export class BitWriter {
  private bytes:number[]=[];private acc=0;private bits=0;
  put(value:number,n:number):void{for(let i=n-1;i>=0;i--){this.acc=(this.acc<<1)|((value>>>i)&1);this.bits++;if(this.bits===8){this.bytes.push(this.acc);this.acc=0;this.bits=0;}}}
  get length():number{return this.bytes.length*8+this.bits;}
  finish():Uint8Array{const out=[...this.bytes];if(this.bits)out.push(this.acc<<(8-this.bits));return Uint8Array.from(out);}
}
export function crc16(data:Uint8Array,start:number,end:number):number{
  let crc=0;for(let i=start;i<end;i++){crc^=data[i]!<<8;for(let b=0;b<8;b++)crc=crc&0x8000?((crc<<1)^0x8005)&0xffff:(crc<<1)&0xffff;}return crc;
}
export class Rng {
  private s:number;constructor(seed:number){this.s=(seed>>>0)||1;}
  next():number{let x=this.s;x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;this.s=x;return x;}
  int(n:number):number{return this.next()%n;}
  chance(p:number):boolean{return this.next()/4294967296<p;}
}
const frameWords=[[64,69,96],[64,70,96],[80,87,120],[80,88,120],[96,104,144],[96,105,144],[112,121,168],[112,122,168],[128,139,192],[128,140,192],[160,174,240],[160,175,240],[192,208,288],[192,209,288],[224,243,336],[224,244,336],[256,278,384],[256,279,384],[320,348,480],[320,349,480],[384,417,576],[384,418,576],[448,487,672],[448,488,672],[512,557,768],[512,558,768],[640,696,960],[640,697,960],[768,835,1152],[768,836,1152],[896,975,1344],[896,976,1344],[1024,1114,1536],[1024,1115,1536],[1152,1253,1728],[1152,1254,1728],[1280,1393,1920],[1280,1394,1920]];
const fbwCount=[2,1,2,3,3,4,4,5];
// A/52 Table 7.9 band edges, Table 7.10 log-addition, Table 7.11 hearing threshold.
const bandEdges=[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,31,34,37,40,43,46,49,55,61,67,73,79,85,97,109,121,133,157,181,205,229,253];
const bandOf=(bin:number)=>{let b=0;while(bandEdges[b+1]!<=bin)b++;return b;};
const latab=[64,63,62,61,60,59,58,57,56,55,54,53,52,52,51,50,49,48,47,47,46,45,44,44,43,42,41,41,40,39,38,38,37,36,36,35,35,34,33,33,32,32,31,30,30,29,29,28,28,27,27,26,26,25,25,24,24,23,23,22,22,21,21,21,20,20,19,19,19,18,18,18,17,17,17,16,16,16,15,15,15,14,14,14,13,13,13,13,12,12,12,12,11,11,11,11,10,10,10,10,10,9,9,9,9,9,8,8,8,8,8,8,7,7,7,7,7,7,6,6,6,6,6,6,6,6,5,5,5,5,5,5,5,5,4,4,4,4,4,4,4,4,4,4,4,3,3,3,3,3,3,3,3,3,3,3,3,3,3,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1];
const hth=[[1232,1264,1408],[1232,1264,1408],[1088,1120,1200],[1024,1040,1104],[992,992,1056],[960,976,1008],[944,960,992],[944,944,976],[928,944,960],[928,928,944],[928,928,944],[928,928,944],[928,928,928],[912,928,928],[912,912,928],[912,912,928],[896,912,928],[896,896,928],[880,896,928],[880,896,928],[864,880,912],[864,880,912],[848,864,912],[848,864,912],[832,848,896],[832,848,896],[816,832,896],[800,832,880],[784,800,864],[768,784,848],[752,768,832],[752,752,816],[752,752,800],[752,752,784],[768,752,768],[784,768,752],[832,800,752],[912,848,752],[992,912,768],[1056,992,784],[1120,1056,816],[1168,1104,848],[1184,1184,960],[1120,1168,1040],[1088,1120,1136],[1088,1088,1184],[1312,1152,1120],[2048,1584,1088],[2112,2112,1104],[2112,2112,1248]];
const baptab=[0,1,1,1,1,1,2,2,3,3,3,4,4,5,5,6,6,6,6,7,7,7,7,8,8,8,8,9,9,9,9,10,10,10,10,11,11,11,11,12,12,12,12,13,13,13,13,14,14,14,14,14,14,14,14,15,15,15,15,15,15,15,15,15];
const quantBits=[0,0,0,3,0,4,5,6,7,8,9,10,11,12,14,16];
const s16=(v:number)=>(v<<16)>>16;
export interface AllocParams {srCode:number;srShift:number;sdecay:number;fdecay:number;sgain:number;dbknee:number;floor:number;fgain:number;snroffset:number;cplfleak:number;cplsleak:number;isLfe:boolean;dba:{mode:number;segs:{offset:number;length:number;value:number}[]}}
/** Naive A/52 7.2.2 bit allocation (PSD integration, excitation, masking curve, delta allocation, bap lookup through
 * table: the A/52 bap table, or the E-AC-3 hebap table of Annex E for AHT channels). */
export function naiveBap(exps:ArrayLike<number>,start:number,end:number,p:AllocParams,table:readonly number[]=baptab):Uint8Array{
  const bap=new Uint8Array(256);
  if(p.snroffset===-960)return bap;
  const psd:number[]=[],bndpsd:number[]=new Array(50).fill(0);
  for(let bin=start;bin<end;bin++)psd[bin]=3072-(exps[bin]!<<7);
  for(let bnd=bandOf(start);bnd<50&&bandEdges[bnd]!<end;bnd++){
    const lo=Math.max(bandEdges[bnd]!,start),hi=Math.min(bandEdges[bnd+1]!,end);let v=psd[lo]!;
    for(let bin=lo+1;bin<hi;bin++){const m=Math.max(v,psd[bin]!),adr=Math.min(m-((v+psd[bin]!+1)>>1),255);v=m+(adr<latab.length?latab[adr]!:0);}
    bndpsd[bnd]=s16(v);
  }
  const bndstrt=bandOf(start),bndend=bandOf(end-1)+1,excite:number[]=new Array(50).fill(0);
  const lowc=(a:number,b0:number,b1:number,bin:number)=>{
    if(bin<7){if(b0+256===b1)return 384;if(b0>b1)return Math.max(0,a-64);return a;}
    if(bin<20){if(b0+256===b1)return 320;if(b0>b1)return Math.max(0,a-64);return a;}
    return Math.max(0,a-128);
  };
  let fastleak=0,slowleak=0,begin:number;
  if(bndstrt===0){
    let lowcomp=lowc(0,bndpsd[0]!,bndpsd[1]!,0);excite[0]=s16(bndpsd[0]!-p.fgain-lowcomp);
    lowcomp=lowc(lowcomp,bndpsd[1]!,bndpsd[2]!,1);excite[1]=s16(bndpsd[1]!-p.fgain-lowcomp);
    begin=7;
    for(let bin=2;bin<7;bin++){
      if(!(p.isLfe&&bin===6))lowcomp=lowc(lowcomp,bndpsd[bin]!,bndpsd[bin+1]!,bin);
      fastleak=bndpsd[bin]!-p.fgain;slowleak=bndpsd[bin]!-p.sgain;excite[bin]=s16(fastleak-lowcomp);
      if(!(p.isLfe&&bin===6)&&bndpsd[bin]!<=bndpsd[bin+1]!){begin=bin+1;break;}
    }
    for(let bin=begin;bin<Math.min(bndend,22);bin++){
      if(!(p.isLfe&&bin===6))lowcomp=lowc(lowcomp,bndpsd[bin]!,bndpsd[bin+1]!,bin);
      fastleak=Math.max(fastleak-p.fdecay,bndpsd[bin]!-p.fgain);slowleak=Math.max(slowleak-p.sdecay,bndpsd[bin]!-p.sgain);
      excite[bin]=s16(Math.max(fastleak-lowcomp,slowleak));
    }
    begin=22;
  }else{begin=bndstrt;fastleak=(p.cplfleak<<8)+768;slowleak=(p.cplsleak<<8)+768;}
  for(let bin=begin;bin<bndend;bin++){fastleak=Math.max(fastleak-p.fdecay,bndpsd[bin]!-p.fgain);slowleak=Math.max(slowleak-p.sdecay,bndpsd[bin]!-p.sgain);excite[bin]=s16(Math.max(fastleak,slowleak));}
  const mask:number[]=new Array(50).fill(0);
  for(let bin=bndstrt;bin<bndend;bin++){
    if(bndpsd[bin]!<p.dbknee)excite[bin]=s16(excite[bin]!+((p.dbknee-bndpsd[bin]!)>>2));
    mask[bin]=Math.max(excite[bin]!,hth[bin>>p.srShift]![p.srCode]!);
  }
  if(p.dba.mode===0||p.dba.mode===1){
    let band=bndstrt;
    for(const seg of p.dba.segs){band+=seg.offset;const delta=seg.value>=4?(seg.value-3)<<7:(seg.value-4)<<7;for(let k=0;k<seg.length;k++){mask[band]=s16(mask[band]!+delta);band++;}}
  }
  for(let bnd=bndstrt,bin=start;bnd<bndend;bnd++){
    const m=(Math.max(mask[bnd]!-p.snroffset-p.floor,0)&0x1fe0)+p.floor;
    for(const hi=Math.min(bandEdges[bnd+1]!,end);bin<hi;bin++)bap[bin]=table[Math.max(0,Math.min(63,(psd[bin]!-m)>>5))]!;
  }
  return bap;
}
export interface SynthOptions {
  readonly seed:number;readonly frames:number;readonly acmod:number;readonly lfeon:0|1;
  readonly fscod?:0|1|2;readonly bsid?:6|8|9|10;readonly frmsizecod?:number;
  readonly blockSwitch?:'none'|'all'|'mixed';readonly dynrng?:boolean;readonly coupling?:boolean;readonly rematrix?:boolean;
  readonly dba?:boolean;readonly skip?:boolean;readonly reuse?:boolean;readonly dither?:'on'|'off'|'mixed';
  /** Exponent range start; lower values give louder coefficients. */
  readonly loudness?:number;
}
interface ChannelState {exps:number[];end:number;start:number;bap:Uint8Array}
/** Frames concatenated; every frame passes the full-frame CRC check (crc1 zero, crc2 fixed). */
export function synthesizeAc3(o:SynthOptions):Uint8Array{
  const rng=new Rng(o.seed),fscod=o.fscod??0,bsid=o.bsid??8,code=o.frmsizecod??37,acmod=o.acmod,lfeon=o.lfeon;
  const frameBytes=frameWords[code]![fscod]!*2,nfchans=fbwCount[acmod]!,srShift=Math.max(bsid,8)-8;
  const out:Uint8Array[]=[];
  for(let f=0;f<o.frames;f++){
    let snrBase=20+rng.int(20);
    for(let attempt=0;;attempt++){
      const frame=synthFrame(rng,o,{fscod,bsid,code,acmod,lfeon,nfchans,srShift,snrBase});
      if(frame.bits<=frameBytes*8-16){
        const bytes=new Uint8Array(frameBytes);bytes.set(frame.data.subarray(0,Math.min(frame.data.length,frameBytes-2)));
        const crc=crc16(bytes,2,frameBytes-2);bytes[frameBytes-2]=crc>>8;bytes[frameBytes-1]=crc&255;out.push(bytes);break;
      }
      snrBase=Math.max(0,snrBase-4);if(attempt>40)throw new Error('AC-3 synthesis cannot fit the frame');
    }
  }
  const total=new Uint8Array(out.reduce((n,b)=>n+b.length,0));let at=0;for(const b of out){total.set(b,at);at+=b.length;}return total;
}
function synthFrame(rng:Rng,o:SynthOptions,c:{fscod:number;bsid:number;code:number;acmod:number;lfeon:number;nfchans:number;srShift:number;snrBase:number}):{data:Uint8Array;bits:number}{
  const w=new BitWriter(),{acmod,lfeon,nfchans,bsid}=c;
  w.put(0x0b77,16);w.put(0,16);w.put(c.fscod,2);w.put(c.code,6);w.put(bsid,5);w.put(rng.int(8),3);w.put(acmod,3);
  if((acmod&1)&&acmod!==1)w.put(rng.int(4),2);
  if(acmod&4)w.put(rng.int(4),2);
  if(acmod===2)w.put(rng.int(4),2);
  w.put(lfeon,1);
  for(let i=0;i<(acmod?1:2);i++){
    w.put(rng.int(32),5);
    const compre=rng.chance(0.5);w.put(compre?1:0,1);if(compre)w.put(rng.int(256),8);
    const lang=rng.chance(0.5);w.put(lang?1:0,1);if(lang)w.put(rng.int(256),8);
    const prod=rng.chance(0.5);w.put(prod?1:0,1);if(prod){w.put(rng.int(32),5);w.put(rng.int(4),2);}
  }
  w.put(rng.int(4),2);
  if(bsid!==6){for(let k=0;k<2;k++){const e=rng.chance(0.3);w.put(e?1:0,1);if(e)w.put(rng.int(1<<14),14);}}
  else{
    const x1=rng.chance(0.7);w.put(x1?1:0,1);if(x1){w.put(rng.int(4),2);w.put(rng.int(8),3);w.put(rng.int(8),3);w.put(rng.int(8),3);w.put(rng.int(8),3);}
    const x2=rng.chance(0.5);w.put(x2?1:0,1);if(x2){w.put(rng.int(4),2);w.put(rng.int(4),2);w.put(rng.int(1024),10);}
  }
  const addbsi=rng.chance(0.2);w.put(addbsi?1:0,1);if(addbsi){const l=rng.int(4);w.put(l,6);for(let k=0;k<=l;k++)w.put(rng.int(256),8);}
  // Audio blocks.
  const channels=nfchans+lfeon,lfe=lfeon?nfchans+1:-1,ch:ChannelState[]=Array.from({length:channels+1},()=>({exps:new Array(256).fill(0),end:0,start:0,bap:new Uint8Array(256)}));
  let cplinu=0,cplbegf=0,cplendf=0,nbands=0,bandSizes:number[]=[],chincpl=new Array(8).fill(0),phsflginu=0;
  const alloc={sdecay:0,fdecay:0,sgain:0,dbknee:0,floor:0};const snr=new Array(8).fill(0),fgain=new Array(8).fill(0);let cplfleak=0,cplsleak=0;
  const dba:{mode:number;segs:{offset:number;length:number;value:number}[]}[]=Array.from({length:8},()=>({mode:2,segs:[]}));
  const stereo=acmod===2,dbaSent:boolean[]=[];let rematbands=0;
  for(let blk=0;blk<6;blk++){
    for(let k=1;k<=nfchans;k++){const mode=o.blockSwitch??'none';w.put(mode==='all'?1:mode==='mixed'?rng.int(2):0,1);}
    for(let k=1;k<=nfchans;k++){const mode=o.dither??'on';w.put(mode==='on'?1:mode==='mixed'?rng.int(2):0,1);}
    for(let i=0;i<(acmod?1:2);i++){const e=!!o.dynrng&&rng.chance(0.6);w.put(e?1:0,1);if(e)w.put(rng.int(256),8);}
    // Coupling strategy (mandatory in block 0).
    const cplstre=blk===0||rng.chance(0.3);w.put(cplstre?1:0,1);
    let newCplStrategy=false;
    if(cplstre){
      cplinu=o.coupling&&acmod>=2&&rng.chance(0.8)?1:0;w.put(cplinu,1);newCplStrategy=true;
      if(cplinu){
        let any=false;for(let k=1;k<=nfchans;k++){chincpl[k]=rng.chance(0.7)?1:0;any||=!!chincpl[k];}
        if(!any)chincpl[1]=1;
        for(let k=1;k<=nfchans;k++)w.put(chincpl[k],1);
        if(stereo){phsflginu=rng.int(2);w.put(phsflginu,1);}
        cplbegf=rng.int(8);cplendf=Math.min(15,cplbegf+rng.int(8));if(cplendf+3<=cplbegf)cplendf=cplbegf;
        w.put(cplbegf,4);w.put(cplendf,4);
        const n=cplendf+3-cplbegf,struct:number[]=[];for(let s=0;s<n-1;s++){struct.push(rng.int(2));w.put(struct[s]!,1);}
        bandSizes=[12];for(let s=1;s<n;s++){if(struct[s-1])bandSizes[bandSizes.length-1]!+=12;else bandSizes.push(12);}nbands=bandSizes.length;
      }else chincpl=new Array(8).fill(0);
    }
    if(cplinu){
      let any=false;
      for(let k=1;k<=nfchans;k++)if(chincpl[k]){
        const e=blk===0||newCplStrategy||rng.chance(0.5);w.put(e?1:0,1);
        if(e){any=true;w.put(rng.int(4),2);for(let b=0;b<nbands;b++){w.put(rng.int(16),4);w.put(rng.int(16),4);}}
      }
      if(stereo&&any&&phsflginu)for(let b=0;b<nbands;b++)w.put(rng.int(2),1);
    }
    if(stereo){
      const e=blk===0||rng.chance(0.4);w.put(e?1:0,1);
      if(e){rematbands=4;if(cplinu&&cplbegf*12+37<=61)rematbands-=1+(cplbegf===0?1:0);for(let b=0;b<rematbands;b++)w.put(o.rematrix===false?0:rng.int(2),1);}
    }
    // Exponent strategies: block 0 always new (a bandwidth change forces new exponents too).
    const reuseOk=blk>0&&!!o.reuse&&!newCplStrategy;
    const strategy=(allow:boolean)=>allow&&rng.chance(0.5)?0:1+rng.int(3);
    const cplexp=cplinu?strategy(reuseOk):-1;if(cplinu)w.put(cplexp,2);
    const chexp:number[]=[];for(let k=1;k<=nfchans;k++){chexp[k]=strategy(reuseOk);w.put(chexp[k]!,2);}
    const lfeexp=lfeon?(reuseOk&&rng.chance(0.5)?0:1):-1;if(lfeon)w.put(lfeexp,1);
    for(let k=1;k<=nfchans;k++)if(chexp[k]){
      if(chincpl[k])ch[k]!.end=cplbegf*12+37;
      else{const bw=blk===0||!ch[k]!.end?rng.int(61):Math.max(0,Math.min(60,Math.round((ch[k]!.end-73)/3)));w.put(bw,6);ch[k]!.end=bw*3+73;}
      ch[k]!.start=0;
    }
    if(cplinu){ch[0]!.start=cplbegf*12+37;ch[0]!.end=(cplendf+3)*12+37;}
    if(lfeon){ch[lfe]!.start=0;ch[lfe]!.end=7;}
    const writeExps=(state:ChannelState,es:number,ngrps:number,absexp:number,first:number,isCpl:boolean)=>{
      const lo=Math.max(0,(o.loudness??4)-4);
      w.put(absexp,4);let prev=isCpl?absexp<<1:absexp;const size=es===3?4:es;let bin=first;
      for(let g=0;g<ngrps;g++){
        const d:number[]=[];for(let k=0;k<3;k++){let delta=rng.int(5)-2;if(prev+delta>24||prev+delta<lo)delta=prev+delta>24?-Math.min(2,prev-lo):Math.min(2,24-prev);prev+=delta;d.push(delta+2);for(let r=0;r<size;r++)state.exps[bin++]=prev;}
        w.put((d[0]!*5+d[1]!)*5+d[2]!,7);
      }
    };
    if(cplinu&&cplexp){const size=3<<(cplexp-1);writeExps(ch[0]!,cplexp,Math.trunc((ch[0]!.end-ch[0]!.start)/size),Math.min(12,rng.int(13)),ch[0]!.start,true);}
    for(let k=1;k<=nfchans;k++)if(chexp[k]){const size=3<<(chexp[k]!-1),abs=Math.max(o.loudness??4,rng.int(16));ch[k]!.exps[0]=abs;writeExps(ch[k]!,chexp[k]!,Math.trunc((ch[k]!.end+size-4)/size),abs,1,false);w.put(rng.int(4),2);}
    if(lfeon&&lfeexp){const abs=Math.max(o.loudness??4,rng.int(16));ch[lfe]!.exps[0]=abs;writeExps(ch[lfe]!,1,2,abs,1,false);}
    // Bit allocation parametric information (mandatory in block 0).
    const baie=blk===0||rng.chance(0.3);w.put(baie?1:0,1);
    if(baie){const s=rng.int(4),fd=rng.int(4),sg=rng.int(4),db=rng.int(4),fl=rng.int(7);w.put(s,2);w.put(fd,2);w.put(sg,2);w.put(db,2);w.put(fl,3);
      alloc.sdecay=[0x0f,0x11,0x13,0x15][s]!>>c.srShift;alloc.fdecay=[0x3f,0x53,0x67,0x7b][fd]!>>c.srShift;alloc.sgain=[0x540,0x4d8,0x478,0x410][sg]!;alloc.dbknee=[0,0x700,0x900,0xb00][db]!;alloc.floor=[0x2f0,0x2b0,0x270,0x230,0x1f0,0x170,0x0f0][fl]!;}
    const snre=blk===0||newCplStrategy&&!!cplinu||rng.chance(0.3);w.put(snre?1:0,1);
    const order=[...(cplinu?[0]:[]),...Array.from({length:nfchans},(_,k)=>k+1),...(lfeon?[lfe]:[])];
    if(snre){const csnr=Math.min(63,c.snrBase+rng.int(4));w.put(csnr,6);for(const k of order){const fsnr=rng.int(16),fg=rng.int(8);w.put(fsnr,4);w.put(fg,3);snr[k]=((csnr-15)<<4)+fsnr<<2;fgain[k]=(fg+1)*0x80;}}
    if(cplinu){const e=blk===0||newCplStrategy||rng.chance(0.3);w.put(e?1:0,1);if(e){cplfleak=rng.int(8);cplsleak=rng.int(8);w.put(cplfleak,3);w.put(cplsleak,3);}}
    const dbaChannels=[...(cplinu?[0]:[]),...Array.from({length:nfchans},(_,k)=>k+1)];
    const deltbaie=!!o.dba&&rng.chance(0.6);w.put(deltbaie?1:0,1);
    if(deltbaie){
      for(const k of dbaChannels){// REUSE (0) needs segments sent earlier in this frame: the decoder keeps older ones across frames.
        const mode=rng.int(3);dba[k]!.mode=blk===0?1:mode===0&&!dbaSent[k]?1:mode;if(dba[k]!.mode===1)dbaSent[k]=true;w.put(dba[k]!.mode,2);}
      for(const k of dbaChannels)if(dba[k]!.mode===1){
        const nseg=1+rng.int(8);w.put(nseg-1,3);dba[k]!.segs=[];let band=k===0?44:0;// the coupling start band may move (up to 44) while NEW segments stay in use
        for(let s=0;s<nseg;s++){
          // Keep every segment start at or below band 49 and its end within the 50 bands (calc_mask refuses otherwise).
          const off=rng.int(Math.min(5,49-band)+1);band+=off;const len=rng.int(Math.min(5,49-band)+1);band+=len;
          const value=rng.int(8);dba[k]!.segs.push({offset:off,length:len,value});w.put(off,5);w.put(len,4);w.put(value,3);
        }
      }
    }else if(blk===0)for(const k of dbaChannels)dba[k]={mode:2,segs:[]};
    for(const k of [...(cplinu?[0]:[]),...Array.from({length:channels},(_,i)=>i+1)]){
      const st=ch[k]!;if(st.end<=st.start){st.bap.fill(0);continue;}
      st.bap=naiveBap(st.exps,st.start,st.end,{srCode:c.fscod,srShift:c.srShift,sdecay:alloc.sdecay,fdecay:alloc.fdecay,sgain:alloc.sgain,dbknee:alloc.dbknee,floor:alloc.floor,fgain:fgain[k]!,snroffset:snr[k]!,cplfleak,cplsleak,isLfe:k===lfe,dba:k===lfe?{mode:2,segs:[]}:dba[k]!});
    }
    const skiple=!!o.skip&&rng.chance(0.4);w.put(skiple?1:0,1);if(skiple){const l=rng.int(12);w.put(l,9);for(let k=0;k<l;k++)w.put(rng.int(256),8);}
    // Mantissas in decode order: each channel, the coupling channel after the first coupled one.
    const groups={b1:0,b2:0,b4:0};let gotCpl=false;
    const mant=(st:ChannelState)=>{for(let bin=st.start;bin<st.end;bin++){const b=st.bap[bin]!;
      if(b===1){if(groups.b1){groups.b1--;}else{w.put(rng.int(32),5);groups.b1=2;}}
      else if(b===2){if(groups.b2){groups.b2--;}else{w.put(rng.int(128),7);groups.b2=2;}}
      else if(b===4){if(groups.b4){groups.b4=0;}else{w.put(rng.int(128),7);groups.b4=1;}}
      else if(b)w.put(rng.int(1<<quantBits[b]!),quantBits[b]!);}};
    for(let k=1;k<=channels;k++){mant(ch[k]!);if(chincpl[k]&&cplinu&&!gotCpl){mant(ch[0]!);gotCpl=true;}}
  }
  return {data:w.finish(),bits:w.length};
}
