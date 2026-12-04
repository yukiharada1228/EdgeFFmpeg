export const videoRateColonCases:string[]=[];
for(const num of [-2147483648,-2147483647,-1001001,-1,0,1,1001000,1001001,2147483647])for(const den of [-2147483648,-2147483647,-1001001,-1,0,1,1001000,1001001,2147483647])videoRateColonCases.push(`${num}:${den}`);
for(const leading of ['',' ','\t','\n','\r\v\f'])for(const between of ['',' ','\t','\n'])for(const num of ['25','+25','00025'])videoRateColonCases.push(`${leading}${num}:${between}+1`);
videoRateColonCases.push('25:1 ','25 :1','25:1\t','25:1x','25:1:1','25::1',':1','1:','ntsc:1','1.0:1','1:+','+:1','1:0','0:0','1:-1','-1:1','-1:-1');
for(const trailing of [' ','\t','\n','\r','\v','\f','\r\n','\n\n'])videoRateColonCases.push('25:1'+trailing);
export const videoRateColonCliCases=['30000:1001','1001001:999983','-25:-1',' \t+25: \t+1','1:2147483647','2147483647:1'] as const;
