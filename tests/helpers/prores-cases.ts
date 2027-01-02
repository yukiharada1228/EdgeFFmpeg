// Deterministic 10-bit planar rawvideo inputs and CLI cases for the ProRes encoder.
export type ProresInputFormat='yuv422p10le'|'yuv444p10le'|'yuva444p10le';
export type ProresContent='gradient'|'noise'|'wild'|'flat';

export function proresPlaneWidths(pixelFormat:ProresInputFormat,width:number):number[]{
  const chroma=pixelFormat==='yuv422p10le'?(width+1)>>1:width;
  return [width,chroma,chroma,...(pixelFormat==='yuva444p10le'?[width]:[])];
}
export function proresFrameBytes(pixelFormat:ProresInputFormat,width:number,height:number):number{
  return proresPlaneWidths(pixelFormat,width).reduce((sum,w)=>sum+w*height*2,0);
}
/** Little-endian 16-bit samples; 'wild' uses the full 16-bit range the rawvideo decoder passes through. */
export function proresInput(pixelFormat:ProresInputFormat,width:number,height:number,frames:number,content:ProresContent='gradient',seed=1):Uint8Array{
  const widths=proresPlaneWidths(pixelFormat,width),out=new Uint8Array(proresFrameBytes(pixelFormat,width,height)*frames);
  let state=(seed*2654435761)>>>0,at=0;
  const next=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state>>>8;};
  for(let frame=0;frame<frames;frame++)for(const [plane,w] of widths.entries())for(let y=0;y<height;y++)for(let x=0;x<w;x++){
    let value:number;
    if(content==='flat')value=plane===3?1023:512;
    else if(content==='noise')value=next()%1024;
    else if(content==='wild')value=next()&0xffff;
    // Gradient with a noisy band and a hard edge, moving per frame.
    else value=y%9<2?next()%1024:((x*29+y*11+frame*97+plane*211)%1024)^(x>(w>>1)?0x155:0);
    out[at++]=value&255;out[at++]=value>>8;
  }
  return out;
}

export interface ProresCase {
  readonly name:string;
  readonly pixelFormat:ProresInputFormat;
  readonly width:number;
  readonly height:number;
  readonly frames:number;
  readonly content:ProresContent;
  readonly before:readonly string[];
  readonly after:readonly string[];
  readonly format:'mov'|'framecrc';
  /** Native succeeds but the request is outside the implemented scope. */
  readonly refused?:string;
  /** Input truncated by this many bytes. */
  readonly truncate?:number;
}
const bitexact=['-flags','+bitexact','-fflags','+bitexact'];
const profiles:Record<ProresInputFormat,readonly (number|null)[]>={yuv422p10le:[0,1,2,3,null],yuv444p10le:[4,5,null],yuva444p10le:[4,5,null]};
const resolutions=[[70,38],[64,32],[200,50]] as const;

export const proresCases:ProresCase[]=[];
for(const pixelFormat of Object.keys(profiles) as ProresInputFormat[])for(const profile of profiles[pixelFormat])for(const [width,height] of resolutions)for(const format of ['mov','framecrc'] as const)
  proresCases.push({name:`matrix/${pixelFormat}/p${profile??'auto'}/${width}x${height}/${format}`,pixelFormat,width,height,frames:2,content:'gradient',before:[],after:['-c:v','prores_aw',...(profile===null?[]:['-profile:v',String(profile)]),...bitexact],format});
const base={pixelFormat:'yuv422p10le' as const,width:70,height:38,frames:2,content:'gradient' as const,before:[] as string[],format:'mov' as const};
const extra:(Partial<ProresCase>&{readonly name:string;readonly after:readonly string[]})[]=[
  {name:'content/wild',content:'wild',after:['-c:v','prores_aw','-profile:v','3',...bitexact]},
  {name:'content/noise-proxy',content:'noise',after:['-c:v','prores_aw','-profile:v','0',...bitexact]},
  {name:'content/flat-alpha',pixelFormat:'yuva444p10le',content:'flat',after:['-c:v','prores_aw',...bitexact]},
  {name:'content/wild-alpha-xq',pixelFormat:'yuva444p10le',content:'wild',after:['-c:v','prores_aw','-profile:v','5',...bitexact]},
  {name:'interlaced/70x38',after:['-c:v','prores_aw','-flags','+ildct+bitexact','-fflags','+bitexact']},
  {name:'interlaced/64x64-hq',width:64,height:64,after:['-c:v','prores_aw','-profile:v','3','-flags','+ildct','-fflags','+bitexact']},
  {name:'interlaced/200x50-444',pixelFormat:'yuv444p10le',width:200,height:50,after:['-c:v','prores_aw','-flags','+ildct','-bitexact']},
  {name:'interlaced/34x35-alpha',pixelFormat:'yuva444p10le',width:34,height:35,after:['-c:v','prores_aw','-flags','ildct','-bitexact']},
  {name:'interlaced/framecrc',format:'framecrc',after:['-c:v','prores_aw','-flags','+ildct']},
  {name:'identity/default-flags',after:['-c:v','prores_aw']},
  {name:'identity/codec-bitexact-only',after:['-c:v','prores_aw','-flags','+bitexact']},
  {name:'identity/format-bitexact-only',after:['-c:v','prores_aw','-fflags','+bitexact']},
  {name:'identity/bitexact-option',after:['-c:v','prores_aw','-bitexact']},
  {name:'identity/prores-name',after:['-c:v','prores','-profile:v','1']},
  {name:'identity/vcodec',after:['-vcodec','prores','-fflags','bitexact']},
  {name:'identity/framecrc-software',format:'framecrc',after:['-c:v','prores']},
  {name:'options/vendor',after:['-c:v','prores_aw','-vendor','apl0',...bitexact]},
  {name:'options/vendor-utf8',after:['-c:v','prores_aw','-vendor','éé',...bitexact]},
  {name:'options/profile-main10',after:['-c:v','prores_aw','-profile:v','main10',...bitexact]},
  {name:'options/profile-unknown',pixelFormat:'yuv444p10le',after:['-c:v','prores_aw','-profile','unknown',...bitexact]},
  {name:'options/profile-plus',after:['-c:v','prores_aw','-profile:v','+1',...bitexact]},
  {name:'options/ks-options-unused',after:['-c:v','prores_aw','-bits_per_mb','100','-quant_mat','hq',...bitexact]},
  {name:'options/map',after:['-map','0:v','-c:v','prores_aw',...bitexact]},
  {name:'timing/ntsc',before:['-framerate','30000/1001'],after:['-c:v','prores_aw',...bitexact]},
  {name:'timing/ntsc-film-alias',before:['-framerate','ntsc-film'],after:['-c:v','prores_aw','-profile:v','1']},
  {name:'timing/ntsc-framecrc',before:['-framerate','30000/1001'],format:'framecrc',after:['-c:v','prores_aw','-bitexact']},
  {name:'timing/input-r24',before:['-r','24'],after:['-c:v','prores_aw',...bitexact]},
  {name:'timing/rate-60-framecrc',before:['-framerate','60'],format:'framecrc',after:['-c:v','prores_aw']},
  {name:'timing/one-frame',frames:3,after:['-c:v','prores_aw','-frames:v','1',...bitexact]},
  {name:'timing/zero-frames',after:['-c:v','prores_aw','-frames:v','0',...bitexact]},
  {name:'timing/zero-frames-default',after:['-c:v','prores_aw','-vframes','0']},
  {name:'timing/zero-frames-framecrc',format:'framecrc',after:['-c:v','prores_aw','-frames:v','0']},
  {name:'timing/empty-input',frames:0,after:['-c:v','prores_aw',...bitexact]},
  {name:'layout/varying-sizes',frames:4,content:'noise',after:['-c:v','prores_aw','-profile:v','2',...bitexact]},
  // About 500 KB per packet: build_chunks pairs samples (2,2,1), giving two stsc runs.
  {name:'layout/multi-chunk',width:640,height:360,frames:5,content:'noise',after:['-c:v','prores_aw','-profile:v','2',...bitexact]},
  // About 1.3 MB per packet: one sample per chunk.
  {name:'layout/sample-over-1mib',width:960,height:540,frames:2,content:'noise',after:['-c:v','prores_aw','-profile:v','3',...bitexact]},
  {name:'layout/extension',format:'mov',after:['-c:v','prores_aw',...bitexact]},
  // Native encoder-initialization and option errors (exit 234, nothing published).
  {name:'error/profile-444-on-422',after:['-c:v','prores_aw','-profile:v','4']},
  {name:'error/profile-422-on-444',pixelFormat:'yuv444p10le',after:['-c:v','prores_aw','-profile:v','2']},
  {name:'error/profile-6',after:['-c:v','prores_aw','-profile:v','6']},
  {name:'error/profile-minus-1',after:['-c:v','prores_aw','-profile:v','-1']},
  {name:'error/profile-hq-name',after:['-c:v','prores_aw','-profile:v','hq']},
  {name:'error/profile-proxy-name',after:['-c:v','prores_aw','-profile:v','proxy']},
  {name:'error/profile-4444',pixelFormat:'yuv444p10le',after:['-c:v','prores_aw','-profile:v','4444']},
  {name:'error/vendor-short',after:['-c:v','prores_aw','-vendor','abc']},
  {name:'error/vendor-long',after:['-c:v','prores_aw','-vendor','abcde']},
  {name:'error/odd-width',width:71,after:['-c:v','prores_aw']},
  {name:'error/odd-width-zero-frames',width:71,after:['-c:v','prores_aw','-frames:v','0']},
  {name:'error/bad-frame-limit',after:['-c:v','prores_aw','-frames:v','x']},
  // Native succeeds; explicitly outside the implemented scope.
  {name:'refused/prores_ks',after:['-c:v','prores_ks'],refused:'prores_ks'},
  {name:'refused/pixel-conversion',after:['-c:v','prores_aw','-pix_fmt','yuv422p10le'],refused:'Unsupported ProRes output option'},
  {name:'refused/profile-fraction',after:['-c:v','prores_aw','-profile:v','1.5'],refused:'profile expression'},
  {name:'refused/interlaced-48',height:48,after:['-c:v','prores_aw','-flags','+ildct'],refused:'multiple of 32'},
  {name:'refused/interlaced-odd-edge',height:33,after:['-c:v','prores_aw','-flags','+ildct'],refused:'empty top-field'},
  {name:'refused/color',after:['-c:v','prores_aw','-color_primaries','bt709'],refused:'Unsupported ProRes output option'},
  {name:'refused/aspect',after:['-c:v','prores_aw','-aspect','16:9'],refused:'Unsupported ProRes output option'},
  {name:'refused/partial-frame',truncate:10,after:['-c:v','prores_aw'],refused:'Incomplete trailing'},
  {name:'refused/slow-rate',before:['-framerate','2'],after:['-c:v','prores_aw'],refused:'rawvideo rates'},
  {name:'refused/other-flag',after:['-c:v','prores_aw','-flags','+gray'],refused:'codec flag'}
];
for(const row of extra)proresCases.push({...base,...row});
