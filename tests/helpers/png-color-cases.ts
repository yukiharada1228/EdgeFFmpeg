export const pngColorPrimaries=[...Array.from({length:22},(_,i)=>i+1),256];
export const pngColorTransfers=[...Array.from({length:18},(_,i)=>i+1),256];
export const pngColorFormatCases=[{colorPrimaries:1,colorTransfer:13,colorRange:1},{colorPrimaries:9,colorTransfer:16,colorRange:2},{colorPrimaries:10,colorTransfer:17,colorRange:0},{colorPrimaries:256,colorTransfer:256,colorRange:1}];
export const pngColorArgs=(metadata:{colorPrimaries:number;colorTransfer:number;colorRange:number})=>['-color_primaries',String(metadata.colorPrimaries),'-color_trc',String(metadata.colorTransfer),'-color_range',String(metadata.colorRange)];
