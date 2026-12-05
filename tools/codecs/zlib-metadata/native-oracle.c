/* Original development oracle: one-call compression against the pinned zlib source. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
int main(int argc,char **argv) {
 if (argc != 2) return 2;
 size_t size=0,capacity=1048576; unsigned char *input=malloc(capacity); if(!input)return 3;
 for(;;){if(size==capacity){capacity*=2;if(capacity>67108864)return 4;void *p=realloc(input,capacity);if(!p)return 3;input=p;}size_t n=fread(input+size,1,capacity-size,stdin);size+=n;if(!n)break;}
 z_stream stream;memset(&stream,0,sizeof(stream));int ret=deflateInit2(&stream,atoi(argv[1]),Z_DEFLATED,15,8,Z_DEFAULT_STRATEGY);if(ret!=Z_OK)return 5;
 size_t bound=deflateBound(&stream,size);unsigned char *output=malloc(bound);if(!output)return 3;
 stream.next_in=input;stream.avail_in=size;stream.next_out=output;stream.avail_out=bound;ret=deflate(&stream,Z_FINISH);if(ret!=Z_STREAM_END)return 6;
 fwrite(output,1,bound-stream.avail_out,stdout);deflateEnd(&stream);free(input);free(output);return 0;
}
