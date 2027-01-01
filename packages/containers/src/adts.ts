// SPDX-License-Identifier: LGPL-2.1-or-later
// ADTS framing of pinned libavformat/adtsenc.c (no ID3v2/APE tags, MPEG-4 ID). See NOTICE-ADTS.
export class AdtsError extends Error {}
const ADTS_HEADER_SIZE = 7, ADTS_MAX_FRAME_BYTES = (1 << 13) - 1;

export interface AdtsConfig { readonly objectType: number; readonly sampleRateIndex: number; readonly channelConfig: number }

/** adts_decode_extradata for a plain AudioSpecificConfig (no PCE, no escape rate). */
export function parseAdtsConfig(asc: Uint8Array): AdtsConfig {
  if (asc.length < 2) throw new AdtsError('Invalid AudioSpecificConfig');
  const bits = (asc[0]! << 8) | asc[1]!;
  const aot = bits >> 11, sri = (bits >> 7) & 15, chcfg = (bits >> 3) & 15;
  if (aot === 31 || aot - 1 > 3 || aot < 1) throw new AdtsError(`MPEG-4 AOT ${aot} is not allowed in ADTS`);
  if (sri === 15) throw new AdtsError('Escape sample rate index illegal in ADTS');
  if (chcfg > 7) throw new AdtsError('channelConfiguration > 7 is not supported in ADTS');
  if (!chcfg) throw new AdtsError('ADTS program config elements are not implemented');
  if (bits & 7) throw new AdtsError('Only frameLengthFlag/dependsOnCoreCoder/extensionFlag 0 is supported in ADTS');
  return {objectType: aot - 1, sampleRateIndex: sri, channelConfig: chcfg};
}

/** adts_write_frame_header + payload; empty packets are dropped as Native does. */
export function adtsFrame(config: AdtsConfig, payload: Uint8Array): Uint8Array {
  if (!payload.length) return payload;
  const full = ADTS_HEADER_SIZE + payload.length;
  if (full > ADTS_MAX_FRAME_BYTES) throw new AdtsError(`frame size too large: ${full} (max ${ADTS_MAX_FRAME_BYTES})`);
  const out = new Uint8Array(full);
  out[0] = 0xff;
  out[1] = 0xf1; // syncword low nibble, ID 0, layer 0, protection_absent 1
  out[2] = (config.objectType << 6) | (config.sampleRateIndex << 2) | (config.channelConfig >> 2);
  out[3] = ((config.channelConfig & 3) << 6) | (full >> 11);
  out[4] = (full >> 3) & 0xff;
  out[5] = ((full & 7) << 5) | 0x1f;
  out[6] = 0xfc;
  out.set(payload, ADTS_HEADER_SIZE);
  return out;
}
