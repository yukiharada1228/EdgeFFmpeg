import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
if(process.platform==='linux'){
 const root=resolve(import.meta.dirname,'../..'),args=process.argv.slice(2);if(args.some(arg=>!['--cli','--encoder','--record-existing'].includes(arg)))throw Error('Unsupported PNG reference build option');
 if(!args.includes('--record-existing'))execFileSync(process.execPath,[resolve(root,'tools/upstream-build/png-linux.mjs')],{cwd:root,stdio:'inherit'});
 execFileSync(process.execPath,[resolve(root,'tools/png-reference/verify.mjs')],{cwd:root,stdio:'inherit'});process.exit(0);
}
const root=resolve(import.meta.dirname,'../..'),source=resolve(root,'upstream/ffmpeg'),encoder=process.argv.includes('--encoder'),cli=process.argv.includes('--cli')||encoder,build=resolve(root,encoder?'.build/png-encoder-reference':cli?'.build/png-cli-reference':'.build/png-reference'),lock=JSON.parse(readFileSync(resolve(root,'compat/upstream.lock.json'))),flags=['--disable-autodetect','--disable-doc','--disable-debug','--disable-x86asm','--disable-everything','--enable-zlib','--enable-decoder=png','--enable-encoder=rawvideo','--enable-parser=png','--enable-demuxer=image2pipe','--enable-muxer=rawvideo','--enable-protocol=pipe','--enable-filter=null','--enable-filter=format','--enable-filter=scale'];
if(cli)flags.push('--enable-encoder=png','--enable-muxer=framecrc','--enable-muxer=image2pipe','--enable-demuxer=rawvideo');
if(encoder)flags.push('--enable-decoder=rawvideo');
const run=(file,args,cwd=build)=>execFileSync(file,args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024}),hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('PNG reference requires clean pinned upstream');
mkdirSync(build,{recursive:true});
if(!process.argv.includes('--record-existing')){execFileSync(resolve(source,'configure'),flags,{cwd:build,stdio:'inherit'});execFileSync('make',['-j4'],{cwd:build,stdio:'inherit'});}
const configuration=readFileSync(resolve(build,'config.h'),'utf8');if(!configuration.includes('"'+flags.join(' ')+'"'))throw Error('PNG reference configuration differs');
writeFileSync(resolve(build,'zlib-version.c'),'#include <stdio.h>\n#include <zlib.h>\nint main(void){puts(ZLIB_VERSION);puts(zlibVersion());return 0;}\n');
run('cc',[resolve(build,'zlib-version.c'),'-lz','-o',resolve(build,'zlib-version')]);
const sdk=process.platform==='darwin'?run('xcrun',['--show-sdk-path']).trim():null,sdkZlib=sdk?resolve(sdk,'usr/lib/libz.tbd'):null;
const metadata={schemaVersion:1,purpose:encoder?'Auxiliary PNG encoder oracle; existing references are unchanged':cli?'Auxiliary PNG CLI oracle; canonical and decoder references are unchanged':'Auxiliary PNG decoder oracle; canonical .build/reference is unchanged',commit:lock.commit,platform:process.platform,arch:process.arch,flags,compiler:run('cc',['--version']),osBuild:process.platform==='darwin'?run('sw_vers',['-buildVersion']).trim():run('uname',['-r']).trim(),sdkZlib:sdkZlib?{path:sdkZlib,sha256:hash(sdkZlib)}:null,zlib:run(resolve(build,'zlib-version'),[]).trim().split('\n'),artifacts:Object.fromEntries(['ffmpeg','ffprobe','zlib-version'].map(name=>[name,hash(resolve(build,name))])),version:run(resolve(build,'ffmpeg'),['-version']),reproducibleToolchainPinned:false};
writeFileSync(resolve(build,'build-metadata.json'),JSON.stringify(metadata,null,2)+'\n');console.log(JSON.stringify(metadata,null,2));
