export class PngError extends Error {}

/** Definite compressed-data rejection, separate from owned resource/extent guards. */
export type PngFrameParameters=Pick<import('@edge-ffmpeg/avutil').VideoFrameData,'width'|'height'|'pixelFormat'|'metadata'>;
export class PngDataError extends PngError {constructor(message:string,readonly frameParameters:PngFrameParameters){super(message);}}
