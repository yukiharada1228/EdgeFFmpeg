// SPDX-License-Identifier: LGPL-2.1-or-later
/* Development-only adapter around verbatim pinned ffmpeg_filter.c functions. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdatomic.h>
#include "libavutil/avutil.h"
#include "libavutil/frame.h"
#include "libavutil/log.h"
#include "libavutil/common.h"
#include "libavutil/avassert.h"
#include "libavutil/mathematics.h"
#include "libavutil/timestamp.h"
enum VideoSyncMethod {VSYNC_PASSTHROUGH,VSYNC_CFR,VSYNC_VFR,VSYNC_VSCFR};
typedef struct {void *graph;_Atomic uint64_t nb_frames_drop,nb_frames_dup;} OutputFilter;
typedef struct {AVFrame *last_frame;int64_t frame_number,frames_prev_hist[3];uint64_t dup_warning;int last_dropped,dropped_keyframe;enum VideoSyncMethod vsync_method;} FPSConvContext;
typedef struct {OutputFilter ofilter;FPSConvContext fps;AVRational tb_out;int64_t next_pts,ts_offset;} OutputFilterPriv;
static const int debug_ts=0;
static const float frame_drop_threshold=0;
static const float dts_error_threshold=108000;
