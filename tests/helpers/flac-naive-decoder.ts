/** Independent, deliberately naive FLAC reader used to check encoder output: bit-at-a-time parsing with BigInt
 * sample arithmetic, bitwise CRCs, no shared code with packages/avcodec. It covers what the encoder writes:
 * fixed-blocksize frames, constant/verbatim/fixed/LPC subframes, Rice/Rice2 partitions, wasted bits and the
 * four channel assignments. */
export interface NaiveStreamInfo {minBlock:number;maxBlock:number;minFrame:number;maxFrame:number;sampleRate:number;channels:number;bits:number;samples:bigint;md5:Uint8Array}
export interface NaiveFrame {offset:number;size:number;blocksize:number;number:number;assignment:number;subframeTypes:number[];samples:bigint[][]}
export interface NaiveFlac {streamInfo:NaiveStreamInfo;blocks:{type:number;last:boolean;data:Uint8Array}[];frames:NaiveFrame[]}
class Bits {
  position=0;
  constructor(readonly data:Uint8Array,start:number){this.position=start*8;}
  bit():number{if(this.position>=this.data.length*8)throw new Error('read past end');const value=(this.data[this.position>>3]!>>(7-(this.position&7)))&1;this.position++;return value;}
  read(n:number):bigint{let value=0n;for(let i=0;i<n;i++)value=(value<<1n)|BigInt(this.bit());return value;}
  num(n:number):number{return Number(this.read(n));}
  signed(n:number):bigint{if(n===0)return 0n;const value=this.read(n);return value>=1n<<BigInt(n-1)?value-(1n<<BigInt(n)):value;}
  unary():number{let count=0;while(this.bit()===0)count++;return count;}
  align():void{this.position=Math.ceil(this.position/8)*8;}
  get byte():number{return this.position>>3;}
}
export function naiveCrc8(data:Uint8Array):number{let crc=0;for(const byte of data){crc^=byte;for(let i=0;i<8;i++)crc=crc&0x80?((crc<<1)^0x07)&0xff:(crc<<1)&0xff;}return crc;}
export function naiveCrc16(data:Uint8Array):number{let crc=0;for(const byte of data){crc^=byte<<8;for(let i=0;i<8;i++)crc=crc&0x8000?((crc<<1)^0x8005)&0xffff:(crc<<1)&0xffff;}return crc;}
const blockSizes=[0,192,576,1152,2304,4608,-1,-2,256,512,1024,2048,4096,8192,16384,32768];
const rates=[0,88200,176400,192000,8000,16000,22050,24000,32000,44100,48000,96000,-1,-2,-3,-4];
function utf8Number(bits:Bits):number{
  const first=bits.num(8);if(first<0x80)return first;
  let count=0;while(first&(0x80>>count))count++;
  let value=first&((1<<(7-count))-1);for(let i=1;i<count;i++){const next=bits.num(8);if((next&0xc0)!==0x80)throw new Error('bad utf8');value=value*64+(next&0x3f);}
  return value;
}
const fixedCoefficients:bigint[][]=[[],[1n],[2n,-1n],[3n,-3n,1n],[4n,-6n,4n,-1n]];
function subframe(bits:Bits,blocksize:number,sampleBits:number):{type:number;samples:bigint[]}{
  if(bits.bit()!==0)throw new Error('subframe padding');
  const type=bits.num(6);let wasted=0;
  if(bits.bit()){wasted=1+bits.unary();}
  const width=sampleBits-wasted,out:bigint[]=[];
  if(type===0){const value=bits.signed(width);for(let i=0;i<blocksize;i++)out.push(value);}
  else if(type===1){for(let i=0;i<blocksize;i++)out.push(bits.signed(width));}
  else{
    let order:number,coefficients:bigint[],shift=0n;
    if(type>=8&&type<=12){order=type-8;for(let i=0;i<order;i++)out.push(bits.signed(width));coefficients=fixedCoefficients[order]!;}
    else if(type>=32){order=type-31;for(let i=0;i<order;i++)out.push(bits.signed(width));const precision=bits.num(4)+1;if(precision===16)throw new Error('bad precision');shift=bits.signed(5);if(shift<0n)throw new Error('negative shift');coefficients=[];for(let i=0;i<order;i++)coefficients.push(bits.signed(precision));}
    else throw new Error(`reserved subframe ${type}`);
    const method=bits.num(2);if(method>1)throw new Error('reserved residual coding');
    const parameterBits=method===0?4:5,escape=method===0?15:31,partitionOrder=bits.num(4),partitions=1<<partitionOrder;
    const residual:bigint[]=[];
    for(let p=0;p<partitions;p++){
      const count=(blocksize>>partitionOrder)-(p===0?order:0),k=bits.num(parameterBits);
      if(k===escape){const raw=bits.num(5);for(let i=0;i<count;i++)residual.push(bits.signed(raw));continue;}
      for(let i=0;i<count;i++){const q=BigInt(bits.unary()),low=bits.read(k),u=(q<<BigInt(k))|low;residual.push(u&1n?-(u>>1n)-1n:u>>1n);}
    }
    for(let i=order;i<blocksize;i++){
      let prediction=0n;for(let j=0;j<order;j++)prediction+=coefficients[j]!*out[i-1-j]!;
      out.push(residual[i-order]!+(prediction>>shift));
    }
  }
  return {type,samples:out.map(value=>value<<BigInt(wasted))};
}
/** Parse a whole .flac file; throws on any structural or CRC error. */
export function naiveDecodeFlac(file:Uint8Array):NaiveFlac{
  if(String.fromCharCode(...file.subarray(0,4))!=='fLaC')throw new Error('no fLaC marker');
  let at=4;const blocks:NaiveFlac['blocks']=[];
  for(;;){const header=file[at]!,length=(file[at+1]!<<16)|(file[at+2]!<<8)|file[at+3]!;blocks.push({type:header&0x7f,last:(header&0x80)!==0,data:file.slice(at+4,at+4+length)});at+=4+length;if(header&0x80)break;}
  const info=new Bits(blocks[0]!.data,0);
  const streamInfo:NaiveStreamInfo={minBlock:info.num(16),maxBlock:info.num(16),minFrame:info.num(24),maxFrame:info.num(24),sampleRate:info.num(20),channels:info.num(3)+1,bits:info.num(5)+1,samples:info.read(36),md5:blocks[0]!.data.slice(18,34)};
  const frames:NaiveFrame[]=[];
  while(at<file.length){
    const bits=new Bits(file,at);
    if(bits.num(15)!==0x7ffc)throw new Error(`frame sync at ${at}`);
    if(bits.bit()!==0)throw new Error('variable blocking');
    const sizeCode=bits.num(4),rateCode=bits.num(4),assignment=bits.num(4),depthCode=bits.num(3);bits.bit();
    const number=utf8Number(bits);
    let blocksize=blockSizes[sizeCode]!;if(blocksize===-1)blocksize=bits.num(8)+1;else if(blocksize===-2)blocksize=bits.num(16)+1;
    const rate=rates[rateCode]!;if(rate===-1)bits.num(8);else if(rate===-2||rate===-3)bits.num(16);else if(rate===-4)throw new Error('invalid rate code');
    const headerCrc=bits.num(8);if(naiveCrc8(file.subarray(at,bits.byte-1))!==headerCrc)throw new Error(`header CRC at ${at}`);
    const depth=[0,8,12,0,16,20,24,32][depthCode]!||streamInfo.bits;
    const channels=assignment<8?assignment+1:2,decoded:bigint[][]=[],types:number[]=[];
    for(let ch=0;ch<channels;ch++){const side=(assignment===8&&ch===1)||(assignment===9&&ch===0)||(assignment===10&&ch===1);const result=subframe(bits,blocksize,depth+(side?1:0));decoded.push(result.samples);types.push(result.type);}
    bits.align();const footer=bits.num(16);if(naiveCrc16(file.subarray(at,bits.byte-2))!==footer)throw new Error(`footer CRC at ${at}`);
    let samples=decoded;
    if(assignment===8)samples=[decoded[0]!,decoded[0]!.map((left,i)=>left-decoded[1]![i]!)];
    else if(assignment===9)samples=[decoded[0]!.map((side,i)=>side+decoded[1]![i]!),decoded[1]!];
    else if(assignment===10)samples=[0,1].map(c=>decoded[0]!.map((mid,i)=>{const side=decoded[1]![i]!,sum=(mid<<1n)|(side&1n);return c===0?(sum+side)>>1n:(sum-side)>>1n;}));
    frames.push({offset:at,size:bits.byte-at,blocksize,number,assignment,subframeTypes:types,samples});
    at=bits.byte;
  }
  return {streamInfo,blocks,frames};
}
