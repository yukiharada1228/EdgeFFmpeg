/** libm calls of the MP3 table initialization (cbrt for x^(4/3), sin/cos for
 * the IMDCT windows, exp2 for the LSF intensity table). For every argument
 * these tables pass, the portable JavaScript results equal the darwin-arm64
 * reference-host libm, so no per-argument corrections are needed: the
 * differential suite compares every initialized table with the tables dumped
 * from the pinned static libavcodec by tools/differential-runner/mp3/oracle.c.
 * A host whose libm differs would need listed exceptions here. */
export function referenceCbrt(value:number):number{return Math.cbrt(value);}
export function referenceSin(value:number):number{return Math.sin(value);}
export function referenceCos(value:number):number{return Math.cos(value);}
export function referenceExp2(value:number):number{return 2**value;}
