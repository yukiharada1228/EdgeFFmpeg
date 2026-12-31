# darwin-libm fixture

`exp-log.json` holds `[input, result]` pairs, as big-endian IEEE binary64 hex, for `exp()` and `log()` of libsystem_m on the pinned darwin-arm64 reference host (macOS 26.5, Darwin 25.5.0, arm64). `tests/unit/darwin-libm.test.ts` checks `packages/avfilter/src/audio/darwin-libm.ts` against it.

The results were recorded by a C program built with `clang -O2` on that host. It reads one hex input per line, calls the libm functions through a `volatile` argument, and prints both results:

```c
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void){
  char line[64];
  while(fgets(line,sizeof line,stdin)){
    uint64_t u=strtoull(line,0,16); double x; memcpy(&x,&u,8);
    volatile double vx=x; double l=log(vx), e=exp(vx); uint64_t a,b; memcpy(&a,&l,8); memcpy(&b,&e,8);
    printf("%016llx %016llx\n",(unsigned long long)a,(unsigned long long)b);
  }
  return 0;
}
```

The input set had 4.4 million arguments: random bit patterns; the dynamics range [-60, 2]; values near 1; positive subnormals; the subnormal-result range (-746, -708); tiny arguments; and uniform arguments in [-746, 710]. The fixture keeps three kinds of input:

- inputs where V8's `Math.exp`/`Math.log` disagree with the host, sampled until a function has 1,000 entries;
- samples from the special paths;
- a random sample.
