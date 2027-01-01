// SPDX-License-Identifier: LGPL-2.1-or-later
export {ALAC_CHANNEL_ELEMENTS,ALAC_CHANNEL_LAYOUTS,ALAC_CHANNEL_LAYOUT_OFFSETS,ALAC_EXTRADATA_SIZE,ALAC_MAX_CHANNELS} from './data.js';
export {AlacEncoder,AlacEncodeError,alacEncoderExtradata,alacMaxFrameSize,ALAC_COMPRESSION_DEFAULT,ALAC_DEFAULT_FRAME_SIZE,ALAC_DEFAULT_MAX_PREDICTION_ORDER,ALAC_DEFAULT_MIN_PREDICTION_ORDER,ALAC_MAX_LPC_ORDER} from './encoder.js';
export type {AlacEncoderOptions,AlacSampleFormat} from './encoder.js';
export {AlacDecoder,AlacError,parseAlacExtradata} from './decoder.js';
export type {AlacDecodedFrame,AlacDecoderOptions} from './decoder.js';
