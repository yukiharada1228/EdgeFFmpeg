import {beforeAll,it,expect} from 'vitest';
import {execFileSync} from 'node:child_process';
import {parseNativeFloatOption} from '../../packages/avformat/src/native-float-option.js';
import {referenceNumericProfile} from '../helpers/reference-numeric-profile.js';
import {pinnedReference,verifyPinnedLibrary} from '../helpers/reference-identity.js';
import {pbmErrorRateValues} from '../helpers/pbm-error-rate-cases.js';
beforeAll(()=>{pinnedReference();verifyPinnedLibrary('libavutil/libavutil.a');execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','float-option'],{timeout:30000});},30000);
it('matches pinned Native av_strtod to float32 acceptance bits suffixes and signed-hex behavior',()=>{
 const values=new Set(pbmErrorRateValues);for(const prefix of 'y z a f p n u m c d h k K M G T P E Z Y'.split(' '))for(const value of ['1','-1','0.5'])for(const binary of ['','i'])for(const bytes of ['','B'])values.add(value+prefix+binary+bytes);
 for(const value of ['-4000','-600','-20','-0','0','20','600','4000'])values.add(value+'dB');
 for(const value of ['1e-45','1e-46','1.17549435e-38','3.4028234663852886e38','3.4028236e38','nan()','nan(123)','nan(a_b)','nan(a-b)','1e','1E+','1e+2','\t.5','0x1p','0x1.8','+0x1.8p-1','-0x1.8p-1','0x1p-149','+0x1p-149','+0x1p-150','-0x1p-150','0x1p-150B','+0x1.000001p-1','+0x1.000003p-1','+0x1.fffffep127','+0x1.ffffffp127'])values.add(value);
 const profile=referenceNumericProfile();for(const value of values){const native=JSON.parse(execFileSync('.build/oracles/float-option/native',[value],{encoding:'utf8',timeout:5000}));let accepted=true,result=0;try{result=parseNativeFloatOption(value,'-max_error_rate',profile);}catch{accepted=false;}expect(accepted,JSON.stringify(value)).toBe(native.accepted);if(accepted){expect(Number.isNaN(result),value).toBe(native.nan);if(!native.nan){const view=new DataView(new ArrayBuffer(4));view.setFloat32(0,result,false);expect(view.getUint32(0,false).toString(16).padStart(8,'0'),value).toBe(native.bits);}}}expect(values.size).toBeGreaterThan(290);
},30000);
