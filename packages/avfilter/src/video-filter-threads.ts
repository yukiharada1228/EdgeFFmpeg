/** Deterministic reviewed Native slice profile; never allocates host threads. */
export function filterThreadProfile(value:number|undefined):number{
 const threads=value===undefined?16:value;
 if(!Number.isInteger(threads)||threads<1||threads>2147483647)throw new RangeError('Invalid video filter thread profile');
 return threads;
}
