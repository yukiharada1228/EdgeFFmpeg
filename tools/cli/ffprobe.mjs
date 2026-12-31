import {loadLauncher} from './launcher-cache.mjs';
// Node runtime entry for the scoped ffprobe port: npm run ffprobe -- --root <directory> -- <ffprobe arguments>
// Relative input names resolve against --root (the virtual filesystem root), like Native's working directory.
const args=process.argv.slice(2),separator=args.indexOf('--');
const root=separator===2&&args[0]==='--root'?args[1]:undefined;
if(!root){
 console.error('Usage: npm run ffprobe -- --root <directory> -- <ffprobe arguments>');
 process.exitCode=2;
}else{
 try{
  const {launcher}=await loadLauncher(`
    import {FFprobe} from '@edge-ffmpeg/avformat';
    import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
    export async function run(root,argv){
      const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
      return new FFprobe({filesystem}).exec(argv);
    }`);
  const result=await launcher.run(root,args.slice(separator+1));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode=result.exitCode;
 }catch(error){
  console.error(error instanceof Error?error.message:String(error));
  process.exitCode=1;
 }
}
