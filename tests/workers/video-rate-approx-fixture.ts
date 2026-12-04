import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
export default {async fetch(request:Request){
 const cases=await request.json() as string[];
 return Response.json(cases.map(text=>{try{const q=parseVideoFrameRate(text);return {num:String(q.num),den:String(q.den)};}catch{return null;}}));
}};
