/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Development-only call into the pinned demuxer timestamp callback. */
#include <stdio.h>
#include <stdlib.h>
#include <inttypes.h>
#include <string.h>
#include "libavformat/avformat.h"
#include "libavformat/demux.h"
#include "libavformat/internal.h"
#include "libavutil/log.h"
int main(int argc,char **argv){
 if(argc<3)return 2;int search=!strcmp(argv[1],"--search"),first=search?3:2;
 AVFormatContext*s=NULL;av_log_set_level(AV_LOG_ERROR);if(avformat_open_input(&s,argv[search?2:1],NULL,NULL)<0)return 3;
 for(int i=first;i<argc;i++){
  int64_t start=strtoll(argv[i],NULL,10);
  if(search){int code=ff_seek_frame_binary(s,0,start,AVSEEK_FLAG_BACKWARD);printf("{\"target\":%"PRId64",\"position\":%"PRId64",\"code\":%d,\"timestamp\":%"PRId64"}\n",start,avio_tell(s->pb),code,ffstream(s->streams[0])->cur_dts);}
  else{int64_t pos=start,ts=ffifmt(s->iformat)->read_timestamp(s,0,&pos,INT64_MAX);printf("{\"start\":%"PRId64",\"position\":%"PRId64",\"timestamp\":%"PRId64"}\n",start,pos,ts);}
 }
 avformat_close_input(&s);return 0;
}
