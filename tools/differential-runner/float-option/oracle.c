#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "libavutil/eval.h"
/* Test-only OPT_TYPE_FLOAT value conversion; never linked into media runtime. */
int main(int argc,char **argv){
    char *tail;
    double value;
    float rounded;
    uint32_t bits;
    if(argc!=2)return 2;
    value=av_strtod(argv[1],&tail);
    if(*tail){puts("{\"accepted\":false}");return 0;}
    rounded=(float)value;
    memcpy(&bits,&rounded,sizeof(bits));
    printf("{\"accepted\":true,\"nan\":%s,\"bits\":\"%08x\"}\n",isnan(rounded)?"true":"false",bits);
    return 0;
}
