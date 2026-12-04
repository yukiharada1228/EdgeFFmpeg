/* Test-only native oracle: never linked into runtime packages. */
#include <stdio.h>
#include <stdlib.h>
#include <zlib.h>
int main(int argc,char **argv) {
 if(argc!=3)return 2;
 unsigned row=(unsigned)strtoul(argv[2],NULL,10);if(!row||row>1048576)return 2;
 unsigned char *input=malloc(row),output[4096];if(!input)return 3;
 z_stream stream={0};if(deflateInit(&stream,atoi(argv[1]))!=Z_OK)return 4;
 stream.next_out=output;stream.avail_out=sizeof(output);
 for(unsigned n=0;n<5;n++){
  if(fread(input,1,row,stdin)!=row)return 5;
  stream.next_in=input;stream.avail_in=row;
  do {if(deflate(&stream,Z_NO_FLUSH)!=Z_OK)return 6;
   if(!stream.avail_out){if(fwrite(output,1,sizeof(output),stdout)!=sizeof(output))return 7;stream.next_out=output;stream.avail_out=sizeof(output);}
  }while(stream.avail_in);
 }
 int result;
 do {result=deflate(&stream,Z_FINISH);if(result!=Z_OK&&result!=Z_STREAM_END)return 8;
  if(!stream.avail_out||result==Z_STREAM_END){unsigned count=sizeof(output)-stream.avail_out;if(fwrite(output,1,count,stdout)!=count)return 9;stream.next_out=output;stream.avail_out=sizeof(output);}
 }while(result!=Z_STREAM_END);
 deflateEnd(&stream);free(input);return 0;
}
