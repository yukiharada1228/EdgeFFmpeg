import type {PngEncodeOptions} from '@edge-ffmpeg/avcodec';
export const pngEncoderHeaderCases:readonly {name:string;options:Partial<PngEncodeOptions>;args:string[]}[]=[
 {name:'dpi72',options:{dpi:72},args:['-dpi','72']},
 {name:'dpi1',options:{dpi:1},args:['-dpi','1']},
 {name:'dpm65536',options:{dpm:65536},args:['-dpm','65536']},
 {name:'aspect4to3',options:{sampleAspectRatio:{num:4n,den:3n}},args:['-aspect','4:3']},
 {name:'significant4',options:{bitsPerRawSample:4},args:['-bits_per_raw_sample','4']},
 {name:'levelMinus2',options:{compressionLevel:-2},args:['-compression_level','-2']},
 {name:'level10',options:{compressionLevel:10},args:['-compression_level','10']},
 {name:'level3',options:{compressionLevel:3},args:['-compression_level','3']},
 {name:'level6',options:{compressionLevel:6},args:['-compression_level','6']},
];
