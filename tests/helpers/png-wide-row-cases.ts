import {pngEncoderFormats} from './png-encode-cases.js';
const bits:Record<string,number>={gray:8,gray16be:16,ya8:16,ya16be:32,rgb24:24,rgb48be:48,rgba:32,rgba64be:64,pal8:8};
export const pngWideRowGroups=pngEncoderFormats.filter(f=>f!=='monob').flatMap(format=>[0,1].map(over=>({format,width:Math.floor((1048576-1)*8/bits[format]!)+over,height:2,name:format+(over?'-over-window':'-within-window')}))).concat([{format:'rgba64be',width:262145,height:2,name:'rgba64be-three-windows'},{format:'rgba64be',width:262149,height:3,name:'rgba64be-three-windows-offset'}]);
export const pngWideRowProfiles=[{prediction:4,level:-1,interlace:false},{prediction:0,level:0,interlace:false},{prediction:5,level:9,interlace:false},{prediction:4,level:6,interlace:true}] as const;
