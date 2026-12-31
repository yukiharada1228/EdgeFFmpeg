#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <stdint.h>
#include <mpfr.h>
static uint64_t s=0x9E3779B97F4A7C15ULL;
static uint64_t xr(void){s^=s<<13;s^=s>>7;s^=s<<17;return s;}
static double u(double lo,double hi){return lo+(hi-lo)*((xr()>>11)*(1.0/9007199254740992.0));}
typedef double (*F)(double);
typedef int (*M)(mpfr_t,const mpfr_t,mpfr_rnd_t);
int main(int argc,char**argv){
  long n=atol(argv[1]);
  struct {const char*name;F f;M m;double lo,hi;int logscale;} t[]={
    {"sin",sin,mpfr_sin,-0.8,3.1415926535897931,0},{"sin-small",sin,mpfr_sin,-40,0,1},
    {"cos",cos,mpfr_cos,-0.8,3.1415926535897931,0},{"cos-small",cos,mpfr_cos,-40,0,1},
    {"tan",tan,mpfr_tan,0,1.5707963267948966,0},{"tan-small",tan,mpfr_tan,-40,0,1},
    {"exp",exp,mpfr_exp,-3.1415926535897931,0,0},{"exp-small",exp,mpfr_exp,-40,0,1},
    {"exp2",exp2,mpfr_exp2,-300,300,0},{"exp2-small",exp2,mpfr_exp2,-40,0,1},
    {"sinh",sinh,mpfr_sinh,0,1,0},{"sinh-large",sinh,mpfr_sinh,1,709,0},{"sinh-small",sinh,mpfr_sinh,-40,0,1}};
  int nt=sizeof(t)/sizeof(t[0]);
  mpfr_t x,y,d;mpfr_init2(x,53);mpfr_init2(y,256);mpfr_init2(d,256);
  for(int k=0;k<nt;k++){double maxe=0,arg=0;
    for(long i=0;i<n;i++){double v=u(t[k].lo,t[k].hi);if(t[k].logscale){v=exp2(v)*(xr()&1?-1:1);if(t[k].f==sinh||t[k].f==exp2||t[k].f==exp)v=fabs(v);if(t[k].f==exp)v=-v;}
      mpfr_set_d(x,v,MPFR_RNDN);t[k].m(y,x,MPFR_RNDN);
      double a=t[k].f(v);if(!isfinite(a)||a==0)continue;
      int e;frexp(a,&e);double ulp=ldexp(1.0,e-53);
      mpfr_set_d(d,a,MPFR_RNDN);mpfr_sub(d,d,y,MPFR_RNDN);double err=fabs(mpfr_get_d(d,MPFR_RNDN))/ulp;
      if(err>maxe){maxe=err;arg=v;}
    }
    printf("%-11s n=%ld maxerr=%.6f ulp at %a\n",t[k].name,n,maxe,arg);fflush(stdout);}
}
