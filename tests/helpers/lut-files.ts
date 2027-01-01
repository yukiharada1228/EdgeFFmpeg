// Deterministic LUT files in the five 3D formats and two 1D formats vf_lut3d.c reads, for the lut3d/lut1d tests.
export const lutRandom=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
const lines=(count:number,seed:number,line:(next:()=>number,index:number)=>string)=>{const next=lutRandom(seed);let text='';for(let index=0;index<count;index++)text+=line(next,index)+'\n';return text;};
/** Values mostly inside [0,1] with excursions below and above, printed with varying precision and an exponent now and then. */
const triple=(next:()=>number,index:number)=>{const value=(scale:number,offset:number,digits:number)=>(next()*scale+offset).toFixed(digits);return index%97===5?`${value(0.9,0,3)}e0\t${value(1,0,6)} ${value(1,0,2)}`:`${value(1.2,-0.1,6)} ${value(1,0,6)}  ${value(1.1,0,5)}`;};
/** Iridas .cube: TITLE, comments, DOMAIN_MIN/MAX (between the size line and the entries, where parse_cube reads them), r fastest. */
export const cubeLut=(size:number,seed:number,domain?:{readonly min:string;readonly max:string})=>`TITLE "edge ${size}"\n# generated\nLUT_3D_SIZE ${size}\n${domain?`DOMAIN_MIN ${domain.min}\nDOMAIN_MAX ${domain.max}\n`:''}\n`+lines(size**3,seed,triple);
/** DaVinci .dat with its optional 3DLUTSIZE directive. */
export const datLut=(size:number,seed:number)=>`# dat\n3DLUTSIZE ${size}\n`+lines(size**3,seed,triple);
/** .3dl: a header line, then 17^3 integer triples (scaled by 1/4096). */
export const lut3dl=(seed:number)=>'0 64 128 192 256 320 384 448 512 576 640 704 768 832 896 960 1023\n'+lines(17**3,seed,next=>`${Math.floor(next()*4400)} ${Math.floor(next()*4096)} ${Math.floor(next()*4096)}`);
/** Pandora .m3d: in/out counts and a permuted values order. */
export const m3dLut=(seed:number,input=125,output=256)=>`# pandora\nin ${input}\nout ${output}\nvalues: g b r\n`+lines(Math.ceil(Math.cbrt(input-0.5))**3,seed,next=>`${Math.floor(next()*output)} ${(next()*(output-1)).toFixed(2)} ${Math.floor(next()*output)}`);
/** cineSpace .csp 3D: metadata block, per-channel preluts (sampled curves when prelut is set, two-point ranges otherwise). */
export const cspLut=(size:number,seed:number,prelut:boolean)=>'CSPLUTV100\n3D\n\nBEGIN METADATA\nedge\nEND METADATA\n'+
 (prelut?'5\n0 0.2 0.45 0.8 1\n0 0.1 0.5 0.9 1\n4\n-0.1 0.3 0.6 1.1\n0 0.2 0.7 1\n3\n0 0.5 1\n0 0.25 1\n':'2\n0 1\n0 1\n2\n0.1 0.9\n0 1.2\n2\n0 1\n0.1 0.8\n')+`\n${size} ${size} ${size}\n`+lines(size**3,seed,triple);
/** Iridas .cube 1D, with LUT_1D_INPUT_RANGE when given. */
export const cube1dLut=(size:number,seed:number,range?:string)=>`TITLE "edge 1d"\nLUT_1D_SIZE ${size}\n${range?`LUT_1D_INPUT_RANGE ${range}\n`:''}`+lines(size,seed,triple);
/** cineSpace .csp 1D: two-point ranges only. */
export const csp1dLut=(size:number,seed:number)=>'CSPLUTV100\n1D\n\n2\n0 1\n0 1\n2\n0.1 0.9\n0 1.2\n2\n0 1\n0.1 0.8\n\n'+`${size}\n`+lines(size,seed,triple);
