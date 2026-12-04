import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
export default {async fetch(request:Request){
 const {cases,numericProfile}=await request.json() as {cases:string[];numericProfile:ExpressionNumericProfile};
 return Response.json(cases.map(text=>{try{const q=parseVideoFrameRate(text,numericProfile);return {num:String(q.num),den:String(q.den)};}catch{return null;}}));
}};
