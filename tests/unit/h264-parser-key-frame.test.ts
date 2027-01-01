import {describe,expect,it} from 'vitest';
import {H264ParserKeyFrames,H264ParserRefusal} from '@edge-ffmpeg/avcodec';

// ---- Bitstream writer for H.264 headers (Exp-Golomb, emulation prevention) ----
class Writer {
  readonly bits:number[]=[];
  u(count:number,value:number){for(let i=count-1;i>=0;i--)this.bits.push(Math.floor(value/2**i)%2);return this;}
  ue(value:number){const code=value+1,length=Math.floor(Math.log2(code));this.u(length,0);this.u(length+1,code);return this;}
  se(value:number){return this.ue(value>0?2*value-1:-2*value);}
  /** rbsp_trailing_bits, then emulation prevention; `header` is the NAL header byte. */
  nal(header:number,trailing=true):number[]{
    const bits=[...this.bits];if(trailing){bits.push(1);while(bits.length%8)bits.push(0);}else while(bits.length%8)bits.push(0);
    const rbsp:number[]=[];for(let i=0;i<bits.length;i+=8)rbsp.push(parseInt(bits.slice(i,i+8).join(''),2));
    const out=[header];let zeros=0;for(const byte of rbsp){if(zeros>=2&&byte<=3){out.push(3);zeros=0;}out.push(byte);zeros=byte===0?zeros+1:0;}
    return out;
  }
}
interface SpsSpec {id:number;refs:number;profile:number;vui:boolean;restriction:boolean}
function sps(spec:SpsSpec):number[]{
  const w=new Writer().u(8,spec.profile).u(8,0).u(8,30).ue(spec.id);
  if(spec.profile===100)w.ue(1).ue(0).ue(0).u(1,0).u(1,0);
  w.ue(0).ue(0).ue(0).ue(spec.refs).u(1,0).ue(19).ue(14).u(1,1).u(1,1).u(1,0);
  if(spec.vui){w.u(1,1).u(1,0).u(1,0).u(1,0).u(1,0).u(1,1).u(32,1).u(32,50).u(1,1).u(1,0).u(1,0).u(1,0);if(spec.restriction)w.u(1,1).u(1,1).ue(0).ue(0).ue(16).ue(16).ue(1).ue(spec.refs);else w.u(1,0);}
  else w.u(1,0);
  return w.nal(0x67);
}
function pps(id:number,spsId:number,refIdx:number):number[]{return new Writer().ue(id).ue(spsId).u(1,0).u(1,0).ue(0).ue(refIdx-1).ue(0).u(1,0).u(2,0).se(0).se(0).se(0).u(1,1).u(1,0).u(1,0).nal(0x68);}
function slice(header:number,sliceType:number,ppsId:number):number[]{return new Writer().ue(0).ue(sliceType).ue(ppsId).u(4,0).ue(0).u(8,0x5a).nal(header);}
/** SEI NAL from [payloadType, payload bytes] messages. */
function sei(messages:readonly (readonly [number,readonly number[]])[]):number[]{
  const out=[0x06];
  for(const [type,payload] of messages){let t=type;while(t>=255){out.push(255);t-=255;}out.push(t);let s=payload.length;while(s>=255){out.push(255);s-=255;}out.push(s);out.push(...payload);}
  out.push(0x80);return out;
}
const recoveryPayload=(count:number)=>{const w=new Writer().ue(count).u(4,0);return w.nal(0).slice(1);};
const avcc=(spsList:readonly number[][],ppsList:readonly number[][],lengthSize=4)=>Uint8Array.from([1,77,0,30,0xfc|(lengthSize-1),0xe0|spsList.length,...spsList.flatMap(unit=>[unit.length>>8,unit.length&255,...unit]),ppsList.length,...ppsList.flatMap(unit=>[unit.length>>8,unit.length&255,...unit])]);
const packet=(units:readonly number[][],lengthSize=4)=>Uint8Array.from(units.flatMap(unit=>[...Array.from({length:lengthSize},(_,i)=>(unit.length>>(8*(lengthSize-1-i)))&255),...unit]));

// ---- Independent naive restatement of the parser's key_frame for well-formed length-prefixed streams ----
// SPS: id -> max_num_ref_frames. PPS: stored only when its SPS exists, keeping that SPS's value. SEI: a recovery point in
// range marks the packet. The first slice decides: IDR, a recovery point, or an I slice whose SPS and PPS allow one reference.
type NaiveState={sps:Map<number,number>;pps:Map<number,{refs:number;refIdx:number}>};
interface Unit {kind:'sps';id:number;refs:number}
interface PpsUnit {kind:'pps';id:number;spsId:number;refIdx:number}
interface SliceUnit {kind:'slice';idr:boolean;sliceType:number;ppsId:number}
interface SeiUnit {kind:'sei';recovery:number|null}
type AnyUnit=Unit|PpsUnit|SliceUnit|SeiUnit|{kind:'aud'};
function naiveKey(state:NaiveState,units:readonly AnyUnit[]):boolean{
  let recovery=false;
  for(const unit of units){
    if(unit.kind==='sps')state.sps.set(unit.id,unit.refs);
    else if(unit.kind==='pps'){const refs=state.sps.get(unit.spsId);if(refs!==undefined)state.pps.set(unit.id,{refs,refIdx:unit.refIdx});}
    else if(unit.kind==='sei'){if(unit.recovery!==null&&unit.recovery<65536)recovery=true;}
    else if(unit.kind==='slice'){
      if(unit.idr||recovery)return true;
      const set=state.pps.get(unit.ppsId);
      return !!set&&set.refs<=1&&set.refIdx<=1&&unit.sliceType%5===2;
    }
  }
  return false;
}
function encode(unit:AnyUnit,random:()=>number):number[]{
  if(unit.kind==='sps')return sps({id:unit.id,refs:unit.refs,profile:random()<0.5?77:100,vui:random()<0.5,restriction:random()<0.5});
  if(unit.kind==='pps')return pps(unit.id,unit.spsId,unit.refIdx);
  if(unit.kind==='slice')return slice(unit.idr?0x65:random()<0.5?0x41:0x01,unit.sliceType,unit.ppsId);
  if(unit.kind==='sei')return sei(unit.recovery===null?[[5,Array.from({length:20},(_,i)=>i+1)]]:[[5,Array.from({length:16},()=>7)],[6,recoveryPayload(unit.recovery)]]);
  return [0x09,0xf0];
}

describe('h264 parser key_frame (AVSTREAM_PARSE_HEADERS)',()=>{
  it('agrees with an independent naive restatement on 4000 generated packets',()=>{
    let seed=0x2545f491;const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/2**32;};const pick=(n:number)=>Math.floor(random()*n);
    let keys=0,heuristic=0;
    for(let stream=0;stream<200;stream++){
      const lengthSize=[1,2,4][pick(3)]!,state:NaiveState={sps:new Map(),pps:new Map()};
      const extraSps:Unit[]=[],extraPps:PpsUnit[]=[];
      for(let i=pick(3);i>0;i--)extraSps.push({kind:'sps',id:pick(3),refs:pick(4)});
      for(let i=pick(3);i>0;i--)extraPps.push({kind:'pps',id:pick(4),spsId:pick(3),refIdx:1+pick(3)});
      naiveKey(state,[...extraSps,...extraPps]);
      const parser=new H264ParserKeyFrames(avcc(extraSps.map(unit=>encode(unit,random)),extraPps.map(unit=>encode(unit,random)),lengthSize));
      for(let n=0;n<20;n++){
        const units:AnyUnit[]=[];
        for(let i=pick(4);i>0;i--){const r=pick(5);units.push(r===0?{kind:'sps',id:pick(3),refs:pick(3)}:r===1?{kind:'pps',id:pick(4),spsId:pick(3),refIdx:1+pick(2)}:r===2?{kind:'sei',recovery:random()<0.5?null:random()<0.8?pick(300):70000+pick(9)}:{kind:'aud'});}
        if(random()<0.9)units.push({kind:'slice',idr:random()<0.15,sliceType:pick(10),ppsId:pick(5)});
        const bytes=units.map(unit=>encode(unit,random));
        if(lengthSize===1&&bytes.some(unit=>unit.length>255))continue;
        const expected=naiveKey(state,units),actual=parser.keyFrame(packet(bytes,lengthSize));
        expect(actual,`stream ${stream} packet ${n}`).toBe(expected);
        if(expected){keys++;const first=units.find(unit=>unit.kind==='slice') as SliceUnit|undefined;if(first&&!first.idr&&!units.some(unit=>unit.kind==='sei'&&unit.recovery!==null&&unit.recovery<65536))heuristic++;}
      }
    }
    expect(keys).toBeGreaterThan(300);expect(heuristic).toBeGreaterThan(30);
  });

  const spsOne=sps({id:0,refs:1,profile:77,vui:false,restriction:false}),ppsOne=pps(0,0,1),idr=slice(0x65,7,0),iSlice=slice(0x61,7,0),pSlice=slice(0x61,5,0);
  it('never flags a packet when the avcC walk fails before nal_length_size is set, or when the length size is wrong',()=>{
    const good=avcc([spsOne],[ppsOne]);
    expect(new H264ParserKeyFrames(good).keyFrame(packet([idr]))).toBe(true);
    // Shorter than 7 bytes, an SPS list running past the record, a length size that does not match the samples.
    for(const record of [good.subarray(0,6),Uint8Array.from([...good.subarray(0,5),0xe2,...good.subarray(6)]),(()=>{const copy=Uint8Array.from(good);copy[6]=0xff;copy[7]=0xff;return copy;})()]){
      const parser=new H264ParserKeyFrames(record);expect(parser.isAvc).toBe(true);expect(parser.lengthSize).toBe(0);expect(parser.keyFrame(packet([idr]))).toBe(false);
    }
    for(const lengthSize of [1,2,3])expect(new H264ParserKeyFrames(avcc([spsOne],[ppsOne],lengthSize)).keyFrame(packet([idr],4)),String(lengthSize)).toBe(false);
    expect(new H264ParserKeyFrames(good).keyFrame(new Uint8Array(0))).toBe(false);
    // A missing PPS count byte reads the zero padding: the record still parses.
    expect(new H264ParserKeyFrames(Uint8Array.from([1,77,0,30,0xff,0xe1,0,spsOne.length,...spsOne])).lengthSize).toBe(4);
  });
  it('parses Annex B when the extradata does not start with configurationVersion 1',()=>{
    for(const extradata of [null,new Uint8Array(0),Uint8Array.from([0,0,1,0x0b,0xff]),Uint8Array.from([2,77,0,30,0xff,0xe0,0])]){
      const parser=new H264ParserKeyFrames(extradata);expect(parser.isAvc).toBe(false);
      expect(parser.keyFrame(packet([idr]))).toBe(false);
      // A 4-byte NAL size of 256..511 reads as a start code followed by its low byte.
      expect(parser.keyFrame(Uint8Array.from([0,0,1,0x65,0x88,0x80]))).toBe(true);
      expect(parser.keyFrame(Uint8Array.from([7,7,0,0,1,0x09,0xf0,0,0,1,0x65,0xb8]))).toBe(true);
    }
    expect(()=>new H264ParserKeyFrames(Uint8Array.from([0,0,0,1,...spsOne]))).toThrow(H264ParserRefusal);
  });
  it('keeps the SPS a PPS was decoded against, ignores PPSs without an SPS and keeps the recovery point for the packet',()=>{
    const spsFour=sps({id:0,refs:4,profile:77,vui:true,restriction:true});
    let parser=new H264ParserKeyFrames(avcc([spsOne],[ppsOne]));
    expect(parser.keyFrame(packet([iSlice]))).toBe(true);expect(parser.keyFrame(packet([pSlice]))).toBe(false);
    // remove_sps keeps the PPS and its SPS reference: the replaced SPS does not change the heuristic until a new PPS.
    expect(parser.keyFrame(packet([spsFour,iSlice]))).toBe(true);expect(parser.keyFrame(packet([ppsOne,iSlice]))).toBe(false);
    parser=new H264ParserKeyFrames(avcc([],[ppsOne]));
    expect(parser.keyFrame(packet([iSlice]))).toBe(false);expect(parser.keyFrame(packet([ppsOne,spsOne,iSlice]))).toBe(false);expect(parser.keyFrame(packet([spsOne,ppsOne,iSlice]))).toBe(true);
    // num_ref_idx_l0_default_active of two defeats the heuristic; an out-of-range pps_id or a missing PPS fails the slice.
    parser=new H264ParserKeyFrames(avcc([spsOne],[pps(0,0,2),pps(1,0,1)]));
    expect(parser.keyFrame(packet([slice(0x61,2,0)]))).toBe(false);expect(parser.keyFrame(packet([slice(0x61,2,1)]))).toBe(true);
    expect(parser.keyFrame(packet([slice(0x61,2,300)]))).toBe(false);expect(parser.keyFrame(packet([slice(0x61,2,9)]))).toBe(false);
    // The recovery point persists across SEI NALs of one packet and resets with the next packet; recovery_frame_cnt must be below 2^16.
    parser=new H264ParserKeyFrames(avcc([spsFour],[ppsOne]));
    expect(parser.keyFrame(packet([sei([[6,recoveryPayload(3)]]),sei([[5,Array(16).fill(1)]]),pSlice]))).toBe(true);
    expect(parser.keyFrame(packet([pSlice]))).toBe(false);
    expect(parser.keyFrame(packet([sei([[6,recoveryPayload(65536)]]),pSlice]))).toBe(false);
    // A failing message (user data shorter than 16 bytes) ends the walk before a later recovery point.
    expect(parser.keyFrame(packet([sei([[5,[1,2,3]],[6,recoveryPayload(0)]]),pSlice]))).toBe(false);
    // Unhandled types never fail; a type whose decoder can fail is refused when a recovery point follows it.
    expect(parser.keyFrame(packet([sei([[200,[1,2,3]],[6,recoveryPayload(0)]]),pSlice]))).toBe(true);
    expect(()=>parser.keyFrame(packet([sei([[4,[1,2,3]],[6,recoveryPayload(0)]]),pSlice]))).toThrow(H264ParserRefusal);
    expect(parser.keyFrame(packet([sei([[4,[1,2,3]]]),idr]))).toBe(true);
  });
  it('reads long Exp-Golomb codes as get_ue_golomb_31 and get_ue_golomb do',()=>{
    const parser=new H264ParserKeyFrames(avcc([spsOne],[ppsOne]));
    // slice_type with six leading zeros: the table gives 32 (32 % 5 = 2, an I slice); with five leading zeros and a zero
    // suffix it gives 31 (a B slice).
    const long=(sliceBits:string)=>{const w=new Writer().ue(0);for(const bit of sliceBits)w.u(1,Number(bit));w.ue(0).u(8,0xa5);return w.nal(0x61);};
    expect(parser.keyFrame(packet([long('0000001000000')]))).toBe(true);
    expect(parser.keyFrame(packet([long('00000100000')]))).toBe(false);
    // pps_id with thirteen leading zeros is AVERROR_INVALIDDATA, which is out of range as an unsigned id.
    const badPps=(()=>{const w=new Writer().ue(0).ue(7).u(13,0).u(1,1).u(13,0).u(8,0xa5);return w.nal(0x61);})();
    expect(parser.keyFrame(packet([badPps]))).toBe(false);
  });
  it('follows extract_rbsp and find_start_code inside a length-prefixed NAL, and the in-band SPS failure rules',()=>{
    const parser=new H264ParserKeyFrames(avcc([spsOne],[ppsOne]));
    // A start code inside an access unit delimiter: the walk continues at the byte after it.
    expect(parser.keyFrame(packet([[0x09,0xf0,0,0,1,0x65,0xb8]]))).toBe(true);
    expect(parser.keyFrame(packet([[0x09,0xf0,0,0,1,0x41,0x9a]]))).toBe(false);
    // An SPS that overreads in band is not stored; through the avcC it is, with ignore_truncation on the third attempt.
    const spsTwo=sps({id:1,refs:0,profile:77,vui:false,restriction:false}),truncated=spsTwo.slice(0,spsTwo.length-2);
    expect(parser.keyFrame(packet([truncated,pps(1,1,1),slice(0x61,7,1)]))).toBe(false);
    const fromRecord=new H264ParserKeyFrames(avcc([truncated],[pps(1,1,1)]));
    expect(fromRecord.keyFrame(packet([slice(0x61,7,1)]))).toBe(true);
    // A record PPS whose SPS is missing fails, is retried escaped, and stays missing; the record still sets the length size.
    const orphan=new H264ParserKeyFrames(avcc([],[pps(1,1,1)]));expect(orphan.lengthSize).toBe(4);expect(orphan.keyFrame(packet([slice(0x61,7,1)]))).toBe(false);
  });
});
