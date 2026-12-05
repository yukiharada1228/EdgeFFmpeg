import {pngFilterFlags,hasPngFilterReference,verifyPngFilterReference,verifyFilterAvailability} from '../png-reference/filter.mjs';
import {readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {resolve,relative} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
if(process.platform==='linux'){
 const root=resolve(import.meta.dirname,'../..'),args=process.argv.slice(2);if(args.some(arg=>arg!=='--record-existing'))throw Error('Unsupported PNG filter build option');if(!hasPngFilterReference(root))throw Error('No reviewed Linux PNG filter pin; candidate builds use the separate CI recipe');
 if(!args.includes('--record-existing'))execFileSync(process.execPath,[resolve(root,'tools/upstream-build/png-filter-linux.mjs')],{cwd:root,stdio:'inherit'});verifyPngFilterReference(root);process.exit(0);
}
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('PNG filter oracle currently requires separately reviewed Darwin arm64 build; Linux recipe/pin is pending');
let output='.build/png-filter-reference';const args=process.argv.slice(2);for(let i=0;i<args.length;i++){if(args[i]==='--record-existing')continue;if(args[i]!=='--out'||!args[i+1]||args[i+1].startsWith('--'))throw Error('Unsupported PNG filter oracle build option');output=args[++i];}
const root=resolve(import.meta.dirname,'../..'),source=resolve(root,'upstream/ffmpeg'),build=resolve(root,output),lock=JSON.parse(readFileSync(resolve(root,'compat/upstream.lock.json'))),flags=pngFilterFlags;
const run=(file,args,cwd=build)=>execFileSync(file,args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024}),hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('PNG reference requires clean pinned upstream');
if(!relative(root,build).startsWith('.build/'))throw Error('PNG filter output must be a generated .build subdirectory');
if(!process.argv.includes('--record-existing'))rmSync(build,{recursive:true,force:true});
mkdirSync(build,{recursive:true});
if(!process.argv.includes('--record-existing')){execFileSync(resolve(source,'configure'),flags,{cwd:build,stdio:'inherit'});execFileSync('make',['-j4'],{cwd:build,stdio:'inherit'});}
const configuration=readFileSync(resolve(build,'config.h'),'utf8');if(!configuration.includes('"'+flags.join(' ')+'"'))throw Error('PNG reference configuration differs');
writeFileSync(resolve(build,'zlib-version.c'),'#include <stdio.h>\n#include <zlib.h>\nint main(void){puts(ZLIB_VERSION);puts(zlibVersion());return 0;}\n');
run('cc',[resolve(build,'zlib-version.c'),'-lz','-o',resolve(build,'zlib-version')]);
const sdk=process.platform==='darwin'?run('xcrun',['--show-sdk-path']).trim():null,sdkZlib=sdk?resolve(sdk,'usr/lib/libz.tbd'):null;
const metadata={schemaVersion:1,purpose:'Auxiliary PNG filter oracle; existing references are unchanged',commit:lock.commit,platform:process.platform,arch:process.arch,flags,compiler:run('cc',['--version']),osBuild:process.platform==='darwin'?run('sw_vers',['-buildVersion']).trim():run('uname',['-r']).trim(),sdkZlib:sdkZlib?{path:sdkZlib,sha256:hash(sdkZlib)}:null,zlib:run(resolve(build,'zlib-version'),[]).trim().split('\n'),artifacts:Object.fromEntries(['ffmpeg','ffprobe','zlib-version'].map(name=>[name,hash(resolve(build,name))])),version:run(resolve(build,'ffmpeg'),['-version']),reproducibleToolchainPinned:false};
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('Pinned upstream changed during PNG filter build');
if(!/^ D\s+png_pipe\s/m.test(run(resolve(build,'ffmpeg'),['-hide_banner','-demuxers'])))throw Error('PNG filter build lacks actual png_pipe demuxer');
verifyFilterAvailability(resolve(build,'ffmpeg'));
writeFileSync(resolve(build,'build-metadata.json'),JSON.stringify(metadata,null,2)+'\n');console.log(JSON.stringify(metadata,null,2));
