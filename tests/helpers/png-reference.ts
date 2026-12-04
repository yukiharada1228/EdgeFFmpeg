import {verifyLinuxPngReference} from '../../tools/png-reference/linux.mjs';
import {existsSync,readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {pinnedReference} from './reference-identity.js';
interface PngReference {commit:string;platform:string;arch:string;flags:string[];osBuild:string;zlib:string[];sdkZlib:{path:string;sha256:string}|null;artifacts:Record<string,string>}
interface Pins {schemaVersion:number;platforms:Record<string,PngReference>}
const load=(path:string)=>JSON.parse(readFileSync(path,'utf8')) as Pins;
const profiles={encoder:{pins:load('compat/png-encoder-reference-pins.json'),directory:'.build/png-encoder-reference',command:'reference:png:encoder'},decoder:{pins:load('compat/png-reference-pins.json'),directory:'.build/png-reference',command:'reference:png'},cli:{pins:load('compat/png-cli-reference-pins.json'),directory:'.build/png-cli-reference',command:'reference:png:cli'}},platform=process.platform+'-'+process.arch,verified=new Set<string>();
export const hasPngEncoderReferencePin=Object.hasOwn(profiles.encoder.pins.platforms,platform);
export const hasPngReferencePin=Object.hasOwn(profiles.decoder.pins.platforms,platform);
export const hasPngCliReferencePin=Object.hasOwn(profiles.cli.pins.platforms,platform);
function verify(kind:keyof typeof profiles):string{
 const {pins,directory,command}=profiles[kind],binary=directory+'/ffmpeg';if(verified.has(kind))return binary;
 pinnedReference();const pin=pins.platforms[platform];if(!pin)throw Error('No reviewed auxiliary PNG '+kind+' reference pin for '+platform);
 if(!existsSync(directory+'/build-metadata.json'))throw Error('PNG auxiliary oracle missing; run npm run '+command);
 if(process.platform==='linux'){const verifiedBinary=verifyLinuxPngReference(process.cwd(),directory,pin,kind);verified.add(kind);return verifiedBinary;}
 const metadata=JSON.parse(readFileSync(directory+'/build-metadata.json','utf8')) as PngReference,lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string};
 if(pins.schemaVersion!==1||pin.commit!==lock.commit||JSON.stringify(metadata)!==JSON.stringify(pin))throw Error('PNG reference metadata differs; run npm run '+command+' and review the profile');
 const hash=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex');
 for(const [name,digest]of Object.entries(pin.artifacts))if(!/^[a-z-]+$/.test(name)||hash(directory+'/'+name)!==digest)throw Error('PNG reference artifact differs: '+name);
 if(pin.sdkZlib&&hash(pin.sdkZlib.path)!==pin.sdkZlib.sha256)throw Error('PNG reference SDK zlib differs');
 const build=process.platform==='darwin'?execFileSync('sw_vers',['-buildVersion'],{encoding:'utf8'}).trim():execFileSync('uname',['-r'],{encoding:'utf8'}).trim();
 if(build!==pin.osBuild||execFileSync(directory+'/zlib-version',[],{encoding:'utf8'}).trim()!==pin.zlib.join('\n'))throw Error('PNG reference runtime dependency differs');
 verified.add(kind);return binary;
}
export function pinnedPngReference():string{return verify('decoder');}
export function pinnedPngCliReference():string{return verify('cli');}

export function pinnedPngEncoderReference():string{return verify('encoder');}
