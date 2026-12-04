#include <stdio.h>
#include <stdint.h>
#include <libavformat/avformat.h>
#include <libavutil/md5.h>
int main(int argc,char **argv){if(argc!=2)return 2;AVFormatContext *s=avformat_alloc_context();AVPacket *p=av_packet_alloc();s->video_codec_id=AV_CODEC_ID_PBM;av_log_set_level(AV_LOG_ERROR);if(avformat_open_input(&s,argv[1],av_find_input_format("pbm_pipe"),NULL)<0)return 3;int result;while((result=av_read_frame(s,p))>=0){uint8_t digest[16];av_md5_sum(digest,p->data,p->size);printf("%lld,%lld,%d,",(long long)p->pts,(long long)p->pos,p->size);for(int i=0;i<16;i++)printf("%02x",digest[i]);printf("\n");av_packet_unref(p);}av_packet_free(&p);avformat_close_input(&s);return result==AVERROR_EOF?0:4;}
