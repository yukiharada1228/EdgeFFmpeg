import {describe,it,expect} from 'vitest';
import {createProresEncoder,ProresError} from '@edge-ffmpeg/avcodec';
import type {ProresEncoderPixelFormat} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {jpegFdctIslow10} from '../../packages/avcodec/src/prores/fdct.js';
import {parseProresProfileOption,parseProresCodecFlags} from '../../packages/avformat/src/prores-output.js';

// ---- Independent restatements (no code shared with the port) ----

/** jfdctint_template.c, BIT_DEPTH 10, restated on BigInt with explicit int32/int16 wrapping. */
function naiveFdct(input:readonly number[]):number[]{
  const i32=(x:bigint)=>BigInt.asIntN(32,x),i16=(x:bigint)=>BigInt.asIntN(16,x);
  const descale=(x:bigint,n:bigint)=>i32(i32(x)+(1n<<(n-1n)))>>n;
  const mul=(a:bigint,c:bigint)=>i32(BigInt.asUintN(32,a)*BigInt.asUintN(32,c));
  const oneD=(v:readonly bigint[],pass:1|2):bigint[]=>{
    const out=new Array<bigint>(8).fill(0n),shift=pass===1?12n:15n;
    const t0=v[0]!+v[7]!,t7=v[0]!-v[7]!,t1=v[1]!+v[6]!,t6=v[1]!-v[6]!,t2=v[2]!+v[5]!,t5=v[2]!-v[5]!,t3=v[3]!+v[4]!,t4=v[3]!-v[4]!;
    const t10=t0+t3,t13=t0-t3,t11=t1+t2,t12=t1-t2;
    out[0]=pass===1?(t10+t11)*2n:descale(t10+t11,2n);out[4]=pass===1?(t10-t11)*2n:descale(t10-t11,2n);
    const z1=mul(t12+t13,4433n);out[2]=descale(z1+mul(t13,6270n),shift);out[6]=descale(z1+mul(t12,-15137n),shift);
    const z5=mul(t4+t6+t5+t7,9633n),a=mul(t4,2446n),b=mul(t5,16819n),c=mul(t6,25172n),d=mul(t7,12299n);
    const y1=mul(t4+t7,-7373n),y2=mul(t5+t6,-20995n),y3=i32(mul(t4+t6,-16069n)+z5),y4=i32(mul(t5+t7,-3196n)+z5);
    out[7]=descale(a+y1+y3,shift);out[5]=descale(b+y2+y4,shift);out[3]=descale(c+y2+y3,shift);out[1]=descale(d+y1+y4,shift);
    return out.map(i16);
  };
  const rows:bigint[][]=[];for(let r=0;r<8;r++)rows.push(oneD(input.slice(r*8,r*8+8).map(BigInt),1));
  const result=new Array<number>(64).fill(0);
  for(let c=0;c<8;c++){const col=oneD(rows.map(row=>row[c]!),2);for(let r=0;r<8;r++)result[r*8+c]=Number(col[r]!);}
  return result;
}
/** Orthogonal DCT-II with the islow 10-bit output scale C(u)C(v)·ΣΣ. */
function floatDct(input:readonly number[]):number[]{
  const out:number[]=[];for(let v=0;v<8;v++)for(let u=0;u<8;u++){let sum=0;for(let y=0;y<8;y++)for(let x=0;x<8;x++)sum+=input[y*8+x]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);out.push(sum*(u?1:Math.SQRT1_2)*(v?1:Math.SQRT1_2));}
  return out;
}

const progressive=[0,1,8,9,2,3,10,11,16,17,24,25,18,19,26,27,4,5,12,20,13,6,7,14,21,28,29,22,15,23,30,31,32,33,40,48,41,34,35,42,49,56,57,50,43,36,37,44,51,58,59,52,45,38,39,46,53,60,61,54,47,55,62,63];
const interlacedScan=[0,8,1,9,16,24,17,25,2,10,3,11,18,26,19,27,32,40,33,34,41,48,56,49,42,35,43,50,57,58,51,59,4,12,5,6,13,20,28,21,14,7,15,22,29,36,44,37,30,23,31,38,45,52,60,53,46,39,47,54,61,62,55,63];
const dcCb=[0x04,0x28,0x28,0x4d,0x4d,0x70,0x70],runCb=[0x06,0x06,0x05,0x05,0x04,0x29,0x29,0x29,0x29,0x28,0x28,0x28,0x28,0x28,0x28,0x4c],levelCb=[0x04,0x0a,0x05,0x06,0x04,0x28,0x28,0x28,0x28,0x4c];
const qpRange=[[8,13],[3,9],[2,6],[1,6],[1,5],[1,4]];

class Bits {
  private at:number;
  constructor(private readonly data:Uint8Array,start:number,private readonly end:number){this.at=start*8;}
  bit(){if(this.at>=this.end*8)throw new Error('read past plane');const v=(this.data[this.at>>3]!>>(7-(this.at&7)))&1;this.at++;return v;}
  read(n:number){let v=0;for(let i=0;i<n;i++)v=v*2+this.bit();return v;}
  restZero(){for(let p=this.at;p<this.end*8;p++)if((this.data[p>>3]!>>(7-(p&7)))&1)return false;return true;}
  peek(){return (this.data[this.at>>3]!>>(7-(this.at&7)))&1;}
}
function codeword(bits:Bits,codebook:number):number{
  const switchBits=(codebook&3)+1,rice=codebook>>5,exp=(codebook>>2)&7;let zeros=0;
  while(bits.peek()===0){bits.bit();zeros++;}
  if(zeros<switchBits){bits.bit();return zeros*2**rice+bits.read(rice);}
  const exponent=zeros-switchBits+exp;return bits.read(exponent+1)-2**exp+switchBits*2**rice;
}
const unmake=(code:number)=>code%2?-(code+1)/2:code/2;
const quantize=(value:number,scale:number)=>Math.trunc(value/scale)+0;

interface Source {width:number;height:number;pixelFormat:ProresEncoderPixelFormat;planes:number[][]}
function randomSource(pixelFormat:ProresEncoderPixelFormat,width:number,height:number,seed:number,max=1024):Source{
  let s=seed>>>0;const next=()=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return s;};
  const cw=pixelFormat==='yuv422p10le'?width/2:width,widths=[width,cw,cw,...(pixelFormat==='yuva444p10le'?[width]:[])];
  return {width,height,pixelFormat,planes:widths.map((w,p)=>Array.from({length:w*height},(_,i)=>(i%w)<3&&p===0?1023:max===1024&&(i>>3)%3===0?((i%w)*17+p*5)%1024:next()%max))};
}
/** Frame with optional row padding, little-endian words. */
function frameOf(source:Source,pad=0):VideoFrameData{
  const cw=source.pixelFormat==='yuv422p10le'?source.width/2:source.width;
  const widths=[source.width,cw,cw,source.width].slice(0,source.planes.length);
  const planes=source.planes.map((values,p)=>{const stride=widths[p]!*2+pad,out=new Uint8Array(stride*source.height).fill(0xa5);for(let y=0;y<source.height;y++)for(let x=0;x<widths[p]!;x++){const v=values[y*widths[p]!+x]!;out[y*stride+x*2]=v&255;out[y*stride+x*2+1]=v>>8;}return out;});
  return {width:source.width,height:source.height,pixelFormat:source.pixelFormat,planes,linesizes:widths.map(w=>w*2+pad),pts:null,metadata:{}};
}

/** Decodes every slice of a packet and checks it against naive pixel fetch + naive DCT + truncating quantization. */
function verifyPacket(packet:Uint8Array,source:Source,profile:number,interlaced:boolean,vendor='fmpg'):void{
  const view=new DataView(packet.buffer,packet.byteOffset,packet.byteLength),{width,height}=source,alpha=source.pixelFormat==='yuva444p10le',is422=profile<4;
  expect(view.getUint32(0)).toBe(packet.length);expect(String.fromCharCode(...packet.subarray(4,8))).toBe('icpf');
  expect(view.getUint16(8)).toBe(148);expect(view.getUint16(10)).toBe(source.pixelFormat==='yuv422p10le'?0:1);
  expect(Buffer.from(packet.subarray(12,16))).toEqual(Buffer.from(vendor,'utf8'));
  expect([view.getUint16(16),view.getUint16(18)]).toEqual([width,height]);
  expect(packet[20]).toBe(0x80|(profile>=4?0x40:0)|(interlaced?0x04:0));
  expect([...packet.subarray(21,28)]).toEqual([0,2,2,2,alpha?2:0,0,3]);
  const qLuma=[...packet.subarray(28,92)],qChroma=[...packet.subarray(92,156)];
  const scan=interlaced?interlacedScan:progressive;let offset=156;
  for(const topField of interlaced?[true,false]:[true]){
    const pictureHeight=!interlaced?height:topField?(height+1)>>1:height>>1,mbWidth=(width+15)>>4,mbHeight=(pictureHeight+15)>>4;
    expect(packet[offset]).toBe(64);const pictureSize=view.getUint32(offset+1),sliceCount=view.getUint16(offset+5);expect(packet[offset+7]).toBe(0x30);
    const slices:{x:number;y:number;count:number}[]=[];
    for(let y=0;y<mbHeight;y++){let x=0,count=8;while(x<mbWidth){while(mbWidth-x<count)count>>=1;slices.push({x,y,count});x+=count;}}
    expect(sliceCount).toBe(slices.length);
    let at=offset+8+slices.length*2,total=8+slices.length*2;
    for(const [index,slice] of slices.entries()){
      const size=view.getUint16(offset+8+index*2),hdr=alpha?8:6;total+=size;
      expect(packet[at]).toBe(hdr<<3);const qp=packet[at+1]!;expect(qp).toBeGreaterThanOrEqual(qpRange[profile]![0]!);expect(qp).toBeLessThanOrEqual(qpRange[profile]![1]!);
      const ySize=view.getUint16(at+2),uSize=view.getUint16(at+4),vSize=alpha?view.getUint16(at+6):size-hdr-ySize-uSize;
      const unsafe=((height&15)!==0&&slice.y===mbHeight-1)||((width&15)!==0&&slice.x+slice.count===mbWidth);
      const fetch=(plane:number,px:number,py:number,clampAlways:boolean)=>{
        const planeWidth=plane===1||plane===2?width>>(is422?1:0):width,stride=plane===1||plane===2?(is422?width/2:width):width;
        let fy=py;
        if(unsafe||clampAlways){px=Math.min(px,planeWidth-1);fy=Math.min(py,(interlaced?height>>1:height)-1);}
        const row=interlaced?fy*2+(topField?0:1):fy;return source.planes[plane]![row*stride+px]!;
      };
      const blocksFor=(plane:number):number[][]=>{
        const chroma=plane===1||plane===2,blocks:number[][]=[];
        for(let mb=0;mb<slice.count;mb++){
          const mbx=slice.x+mb,origins:[number,number][]=!chroma?[[0,0],[8,0],[0,8],[8,8]]:is422?[[0,0],[0,8]]:[[0,0],[0,8],[8,0],[8,8]];
          for(const [ox,oy] of origins){const px0=(chroma&&is422?mbx*8:mbx*16)+ox,py0=slice.y*16+oy,b:number[]=[];for(let y=0;y<8;y++)for(let x=0;x<8;x++)b.push(Number(BigInt.asIntN(16,BigInt(fetch(plane,px0+x,py0+y,false)))));blocks.push(naiveFdct(b));}
        }
        return blocks;
      };
      let planeStart=at+hdr;
      for(const [plane,planeSize] of [[0,ySize],[1,uSize],[2,vSize]] as const){
        const blocks=blocksFor(plane),qm=(plane===0?qLuma:qChroma).map(v=>v*qp),bits=new Bits(packet,planeStart,planeStart+planeSize);
        let prev=unmake(codeword(bits,0xb8)),cb=5,sign=0;expect(prev).toBe(quantize(blocks[0]![0]!-0x4000,qm[0]!));
        for(let b=1;b<blocks.length;b++){const code=codeword(bits,dcCb[cb]!),magnitude=unmake(code),delta=sign?-magnitude:magnitude;sign=delta<0?1:0;cb=Math.min(code,6);prev+=delta;expect(prev).toBe(quantize(blocks[b]![0]!-0x4000,qm[0]!));}
        const expected:number[]=[];for(let i=1;i<64;i++)for(const block of blocks)expected.push(quantize(block[scan[i]!]!,qm[scan[i]!]!));
        const decoded=new Array<number>(expected.length).fill(0);let position=0,prevRun=4,prevLevel=2;
        while(!bits.restZero()){const run=codeword(bits,runCb[prevRun]!),level=codeword(bits,levelCb[prevLevel]!)+1,negative=bits.bit();position+=run;decoded[position++]=negative?-level:level;prevRun=Math.min(run,15);prevLevel=Math.min(level,9);}
        expect(decoded).toEqual(expected);
        planeStart+=planeSize;
      }
      if(alpha){
        const expectedAlpha:number[]=[];
        for(let y=0;y<16;y++)for(let x=0;x<slice.count*16;x++){
          const px=slice.x*16+x,fieldHeight=interlaced?height>>1:height,rows=Math.min(fieldHeight-slice.y*16,16),cols=Math.min(width-slice.x*16,slice.count*16);
          const ry=Math.min(y,rows-1),value=fetch(3,Math.min(px,slice.x*16+cols-1),slice.y*16+ry,true);
          expectedAlpha.push(x<cols?(value<<6)&0xffff:(value<<12)&0xffff);
        }
        const bits=new Bits(packet,planeStart,at+size),values:number[]=[];let prev=0xffff;
        const diff=()=>{const raw=bits.bit()?bits.read(16):(()=>{const m=bits.read(6)+1;return bits.bit()?-m:m;})();prev=(prev+raw)&0xffff;values.push(prev);};
        const run=()=>{if(bits.bit())return 0;const low=bits.read(4);return low?low:bits.read(11);};
        // Layout: diff (run diff)* run, the last run completing the slice.
        diff();for(;;){const r=run();for(let i=0;i<r;i++)values.push(prev);if(values.length>=expectedAlpha.length)break;diff();}
        expect(values).toEqual(expectedAlpha);expect(bits.restZero()).toBe(true);
      }
      at+=size;
    }
    expect(pictureSize).toBe(total);offset+=total;
  }
  expect(offset).toBe(packet.length);
}

describe('ProRes forward DCT',()=>{
  it('matches the BigInt restatement on random, extreme and wrapped int16 blocks',()=>{
    let s=7;const next=()=>{s=(Math.imul(s,1103515245)+12345)>>>0;return s>>>8;};
    const blocks=[Array(64).fill(0),Array(64).fill(1023),Array(64).fill(32767),Array(64).fill(-32768),Array.from({length:64},(_,i)=>i%2?32767:-32768)];
    for(let n=0;n<400;n++)blocks.push(Array.from({length:64},()=>n%2?next()%1024:((next()&0xffff)<<16)>>16));
    for(const input of blocks){const block=Int16Array.from(input);jpegFdctIslow10(block);expect([...block]).toEqual(naiveFdct(input));}
  });
  it('approximates the scaled floating-point DCT-II for 10-bit input',()=>{
    let s=3;const next=()=>{s=(Math.imul(s,1103515245)+12345)>>>0;return (s>>>8)%1024;};
    for(let n=0;n<100;n++){const input=Array.from({length:64},next),block=Int16Array.from(input);jpegFdctIslow10(block,0);const reference=floatDct(input);for(let i=0;i<64;i++)expect(Math.abs(block[i]!-reference[i]!)).toBeLessThanOrEqual(2);}
    const flat=Int16Array.from(Array(64).fill(512));jpegFdctIslow10(flat);expect(flat[0]).toBe(0x4000);expect([...flat.subarray(1)].every(v=>v===0)).toBe(true);
  });
});

describe('ProRes encoder bitstream',()=>{
  const cases:[ProresEncoderPixelFormat,number,number,number|undefined,boolean,number][]=[
    ['yuv422p10le',70,38,0,false,0],['yuv422p10le',70,38,1,false,6],['yuv422p10le',200,50,2,false,0],['yuv422p10le',64,32,3,false,4],['yuv422p10le',70,38,undefined,true,2],['yuv422p10le',64,64,3,true,0],
    ['yuv444p10le',70,38,4,false,0],['yuv444p10le',130,17,5,false,2],['yuv444p10le',70,35,undefined,true,0],
    ['yuva444p10le',70,38,4,false,0],['yuva444p10le',34,35,5,true,8],['yuva444p10le',16,16,undefined,false,0]
  ];
  it.each(cases)('%s %ix%i profile %s interlaced %s padding %i decodes to the naive quantized DCT',(pixelFormat,width,height,profile,interlaced,pad)=>{
    const source=randomSource(pixelFormat,width,height,width*31+height,pixelFormat==='yuva444p10le'&&width===34?65536:1024);
    const encoder=createProresEncoder({width,height,pixelFormat,...(profile===undefined?{}:{profile}),interlaced,maxPacketBytes:1<<24});
    const effective=profile??(pixelFormat==='yuv422p10le'?2:4);
    expect(encoder.info).toEqual({profile:effective,codecTag:['apco','apcs','apcn','apch','ap4h','ap4x'][effective],bitsPerCodedSample:pixelFormat==='yuva444p10le'?32:0,bitsPerRawSample:10,interlaced});
    const packet=encoder.encode(frameOf(source,pad));
    verifyPacket(packet,source,effective,interlaced);
    // Padded and tight strides produce identical packets; packets are owned.
    expect(Buffer.from(encoder.encode(frameOf(source,0))).equals(Buffer.from(packet))).toBe(true);
  });
  it('writes a four-byte UTF-8 vendor and frame colour values through int_from_list_or_default',()=>{
    const source=randomSource('yuv422p10le',32,16,5),encoder=createProresEncoder({width:32,height:16,pixelFormat:'yuv422p10le',vendor:'éé',maxPacketBytes:1<<20});
    verifyPacket(encoder.encode(frameOf(source)),source,2,false,'éé');
    const frame=frameOf(source);frame.metadata={colorPrimaries:1,colorTransfer:'linear',colorSpace:7};
    const packet=encoder.encode(frame);expect([...packet.subarray(22,25)]).toEqual([1,0,0]);
    frame.metadata={colorPrimaries:9,colorTransfer:16,colorSpace:9};expect([...encoder.encode(frame).subarray(22,25)]).toEqual([9,16,9]);
  });
});

describe('ProRes encoder refusals',()=>{
  const base={width:32,height:16,pixelFormat:'yuv422p10le' as const,maxPacketBytes:1<<20};
  it.each([
    [{width:33},'invalid-argument','multiple of 2'],[{width:65536},'invalid-argument','65534x65535'],[{height:65536},'invalid-argument','65534x65535'],
    [{vendor:'abc'},'invalid-argument','4 bytes'],[{vendor:'abcde'},'invalid-argument','4 bytes'],[{vendor:'ab\0c'},'invalid-argument','4 bytes'],
    [{profile:-1},'invalid-argument','unknown profile -1'],[{profile:6},'invalid-argument','unknown profile 6'],[{profile:4},'invalid-argument','need YUV444P10'],
    [{pixelFormat:'yuv444p10le',profile:3},'invalid-argument','need YUV422P10'],[{pixelFormat:'yuva444p10le',profile:0},'invalid-argument','need YUV422P10'],
    [{pixelFormat:'yuv420p10le'},'unsupported','yuv422p10le'],[{interlaced:true,height:48},'unsupported','multiple of 32'],[{interlaced:true,height:33},'unsupported','empty top-field'],
    [{maxPacketBytes:0},'resource-budget','budget'],[{width:0},'invalid-argument','width'],[{profile:1.5},'invalid-argument','profile']
  ] as const)('refuses %j',(override,code,message)=>{
    let caught:unknown;try{createProresEncoder({...base,...override} as never);}catch(error){caught=error;}
    expect(caught).toBeInstanceOf(ProresError);expect((caught as ProresError).code).toBe(code);expect((caught as ProresError).message).toContain(message);
  });
  it('validates frames, packet budgets and cancellation',()=>{
    const source=randomSource('yuv422p10le',32,16,9),encoder=createProresEncoder(base),frame=frameOf(source);
    expect(()=>encoder.encode({...frame,width:30})).toThrow(/does not match/);
    expect(()=>encoder.encode({...frame,planes:frame.planes.slice(0,2),linesizes:frame.linesizes.slice(0,2)})).toThrow(/plane count/);
    expect(()=>encoder.encode({...frame,linesizes:[63,32,32]})).toThrow(/plane storage/);
    expect(()=>encoder.encode({...frame,planes:[frame.planes[0]!.subarray(1),frame.planes[1]!,frame.planes[2]!]})).toThrow(/plane storage/);
    expect(()=>createProresEncoder({...base,maxPacketBytes:100}).encode(frame)).toThrow(/packet budget/);
    const controller=new AbortController(),cancelled=createProresEncoder({...base,signal:controller.signal});controller.abort();
    expect(()=>cancelled.encode(frame)).toThrow();
  });
});

describe('ProRes CLI option parsing',()=>{
  it('parses profile integers and avctx.profile constants like set_string_number',()=>{
    expect(parseProresProfileOption('3')).toBe(3);expect(parseProresProfileOption('+1')).toBe(1);expect(parseProresProfileOption('-1')).toBe(-1);
    expect(parseProresProfileOption('unknown')).toBe(-99);expect(parseProresProfileOption('main10')).toBe(2);expect(parseProresProfileOption('default')).toBe(-99);
    expect(()=>parseProresProfileOption('hq')).toThrow(/Unable to parse/);expect(()=>parseProresProfileOption('4444xq')).toThrow(/expression/);
    expect(()=>parseProresProfileOption('1.5')).toThrow(/expression/);expect(()=>parseProresProfileOption('PI')).toThrow(/expression/);
    expect(()=>parseProresProfileOption('99999999999')).toThrow(/out of range/);
  });
  it('parses the implemented codec flags only',()=>{
    expect(parseProresCodecFlags('+ildct')).toEqual({bitexact:false,interlaced:true});
    expect(parseProresCodecFlags('bitexact+ildct')).toEqual({bitexact:true,interlaced:true});
    expect(parseProresCodecFlags('+ildct-ildct')).toEqual({bitexact:false,interlaced:false});
    expect(()=>parseProresCodecFlags('+gray')).toThrow(/codec flag/);expect(()=>parseProresCodecFlags('')).toThrow(/syntax/);
  });
});
