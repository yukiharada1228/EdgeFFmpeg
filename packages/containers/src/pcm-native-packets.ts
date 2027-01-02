import type {ContainerFraming} from './registry-descriptor.js';
/**
 * Native packet sizes, in samples, of a framed PCM range: the same grouping framecrc applies to contiguous chunks (first packet,
 * span, packet schedule or sections, and a short final packet), for muxers that need each native packet's size before its bytes.
 */
export function* nativePcmPacketSizes(framing:ContainerFraming):Generator<bigint,void,undefined>{
  const {sampleCount,samplesPerPacket}=framing,sections=framing.sections,schedule=framing.packetSchedule;
  if(samplesPerPacket<1n||sampleCount<0n)throw new RangeError('Invalid PCM packet framing');
  let emitted=0n,scheduledPacket=0n;
  const scheduledLimit=()=>{
    if(!schedule||scheduledPacket===schedule.packetCount)return 1n;
    const next=schedule.samplesForPackets(scheduledPacket+1n);
    if(typeof next!=='bigint'||next<=emitted||next>sampleCount)throw new RangeError('Invalid scheduled PCM packet');
    return next-emitted;
  };
  let limit=framing.firstPacketSamples??samplesPerPacket;
  if(schedule)limit=scheduledLimit();
  let sectionIndex=0,sectionRemaining=sections?.[0]?.samples??0n;
  if(sections?.length){const first=sections[0]!.firstPacketSamples??sections[0]!.span;limit=sectionRemaining<first?sectionRemaining:first;}
  while(emitted<sampleCount){
    if(limit<1n)throw new RangeError('Invalid PCM packet framing');
    const size=sampleCount-emitted<limit?sampleCount-emitted:limit;
    yield size;emitted+=size;
    if(schedule){scheduledPacket++;limit=scheduledLimit();}
    else if(sections){
      sectionRemaining-=size;let span=sections[sectionIndex]?.span??1n;
      if(sectionRemaining===0n){sectionIndex++;sectionRemaining=sections[sectionIndex]?.samples??0n;span=sections[sectionIndex]?.firstPacketSamples??sections[sectionIndex]?.span??1n;}
      limit=sectionRemaining>0n&&sectionRemaining<span?sectionRemaining:span;
    }else limit=samplesPerPacket;
  }
}
