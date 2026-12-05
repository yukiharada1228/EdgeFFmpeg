/** Launcher-only limits; media arguments after -- retain FFmpeg parsing. */
export const launcherBudgetOptions=Object.freeze({
 '--max-resident-bytes':'maxResidentBytes',
 '--max-buffer-bytes':'maxBufferBytes',
 '--max-cpu-time-ms':'maxCpuTimeMs',
 '--max-pending-packets':'maxPendingPackets'
});
export class LauncherBudgetError extends Error {}
export function resolveLauncherBudget(settings,hasCodecModule){
 const selected=Object.entries(launcherBudgetOptions).filter(([name])=>Object.hasOwn(settings,name));
 if(!selected.length)return undefined;
 const budget=hasCodecModule?{maxResidentBytes:134217728,maxBufferBytes:1048576,maxCpuTimeMs:60000,maxPendingPackets:32}:{maxResidentBytes:67108864,maxBufferBytes:65536,maxCpuTimeMs:10000,maxPendingPackets:8};
 for(const [name,key]of selected){const text=settings[name],value=Number(text);if(typeof text!=='string'||!/^\d+$/.test(text)||!Number.isSafeInteger(value)||value<=0)throw new LauncherBudgetError(name+' requires a positive safe decimal integer');budget[key]=value;}
 if(budget.maxBufferBytes>budget.maxResidentBytes)throw new LauncherBudgetError('Buffer limit exceeds resident limit');
 return budget;
}
