/* Development-only direct callback into the pinned ADPCM decoder. */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include "libavcodec/avcodec.h"
#include "libavcodec/codec_internal.h"
#include "libavutil/log.h"
int main(int argc,char **argv){
 if(argc!=6)return 2;av_log_set_level(AV_LOG_QUIET);
 FILE *in=fopen(argv[1],"rb");if(!in)return 3;fseek(in,0,SEEK_END);long length=ftell(in);rewind(in);if(length<0||length>1048576){fclose(in);return 4;}
 const AVCodec *codec=avcodec_find_decoder(AV_CODEC_ID_ADPCM_IMA_WAV);if(!codec){fclose(in);return 5;}
 AVCodecContext *ctx=avcodec_alloc_context3(codec);AVFrame *frame=av_frame_alloc();AVPacket *packet=av_packet_alloc();if(!ctx||!frame||!packet)return 6;
 av_channel_layout_default(&ctx->ch_layout,atoi(argv[2]));ctx->bits_per_coded_sample=atoi(argv[3]);ctx->block_align=atoi(argv[4]);ctx->sample_rate=atoi(argv[5]);
 int opened=avcodec_open2(ctx,codec,NULL),got=0,consumed=opened;
 if(opened>=0){if(av_new_packet(packet,(int)length)<0)return 7;if(fread(packet->data,1,length,in)!=(size_t)length)return 8;consumed=ffcodec(codec)->cb.decode(ctx,frame,&got,packet);}fclose(in);
 printf("{\"code\":%d,\"got\":%d,\"samples\":%d,\"format\":%d,\"pcm\":\"",consumed,got,got?frame->nb_samples:0,got?frame->format:-1);
 if(got)for(int n=0;n<frame->nb_samples;n++)for(int c=0;c<ctx->ch_layout.nb_channels;c++){uint16_t v=((int16_t*)frame->extended_data[c])[n];printf("%02x%02x",v&255,v>>8);}
 puts("\"}");av_packet_free(&packet);av_frame_free(&frame);avcodec_free_context(&ctx);return 0;
}
