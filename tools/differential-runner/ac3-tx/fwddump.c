/* Forward MDCT oracle for the AC-3 encoders: links the pinned reference libavutil.a and runs
 * av_tx_init(AV_TX_FLOAT_MDCT, forward, 256, scale -2/512) (ac3_float_mdct_init) or
 * av_tx_init(AV_TX_INT32_MDCT, forward, 256, scale -1.0f) (ac3_fixed_mdct_init) on 512-sample
 * blocks read from stdin, writing the 256 coefficients of each block to stdout.
 * usage: fwddump float|int32 [tables]   (TXDEBUG=1 prints the av_tx codelet selection and transform tree)
 * build: node tools/differential-runner/build-oracle.mjs ac3-forward-mdct (.build/oracles/ac3-forward-mdct/native) */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include "libavutil/tx.h"
#include "libavutil/log.h"
#include "libavutil/mem.h"
#define TX_FLOAT
#include "libavutil/tx_priv.h"
int main(int argc, char **argv) {
    int fixed = !strcmp(argv[1], "int32"), tables = argc > 2 && !strcmp(argv[2], "tables");
    AVTXContext *tx; av_tx_fn fn;
    if (getenv("TXDEBUG")) av_log_set_level(AV_LOG_TRACE);
    if (fixed) { const float scale = -1.0f; if (av_tx_init(&tx, &fn, AV_TX_INT32_MDCT, 0, 256, &scale, 0) < 0) return 1; }
    else { const float scale = -2.0 / 512; if (av_tx_init(&tx, &fn, AV_TX_FLOAT_MDCT, 0, 256, &scale, 0) < 0) return 1; }
    if (tables) {
        fwrite(tx->exp, 8, 128, stdout);
        fwrite(tx->map, 4, 128, stdout);
        return 0;
    }
    void *in = av_malloc(512 * 4), *out = av_malloc(256 * 4);
    while (fread(in, 4, 512, stdin) == 512) {
        fn(tx, out, in, 4);
        fwrite(out, 4, 256, stdout);
    }
    return 0;
}
