/* Original EdgeFFmpeg bounded metadata streaming ABI. zlib is separately licensed. */
#include <stdlib.h>
#include <stdint.h>
#include <zlib.h>
#define INPUT_MAX 1048576
#define OUTPUT_MAX 4096
struct edge_metadata { z_stream z; unsigned char *input; unsigned char output[OUTPUT_MAX]; unsigned capacity, produced; int encode, finishing, ended; };
unsigned edge_zmeta_abi(void) { return 1; }
void *edge_zmeta_create(int encode, int level, unsigned capacity) {
 if ((encode != 0 && encode != 1) || level < -1 || level > 9 || !capacity || capacity > INPUT_MAX) return NULL;
 struct edge_metadata *ctx = calloc(1, sizeof(*ctx)); if (!ctx) return NULL;
 ctx->input = malloc(capacity); if (!ctx->input) { free(ctx); return NULL; }
 ctx->capacity = capacity; ctx->encode = encode;
 int result = encode ? deflateInit2(&ctx->z, level, Z_DEFLATED, 15, 8, Z_DEFAULT_STRATEGY) : inflateInit(&ctx->z);
 if (result != Z_OK) { free(ctx->input); free(ctx); return NULL; }
 return ctx;
}
void *edge_zmeta_input(struct edge_metadata *ctx) { return ctx->input; }
void *edge_zmeta_output(struct edge_metadata *ctx) { return ctx->output; }
unsigned edge_zmeta_produced(struct edge_metadata *ctx) { return ctx->produced; }
unsigned edge_zmeta_remaining(struct edge_metadata *ctx) { return ctx->z.avail_in; }
int edge_zmeta_begin(struct edge_metadata *ctx, unsigned length, int finish) {
 if (ctx->ended || ctx->z.avail_in || length > ctx->capacity || (finish != 0 && finish != 1) || (!ctx->encode && finish) || ctx->finishing) return Z_STREAM_ERROR;
 ctx->z.next_in = ctx->input; ctx->z.avail_in = length; ctx->finishing = finish; return Z_OK;
}
int edge_zmeta_step(struct edge_metadata *ctx, unsigned limit) {
 if (ctx->ended || !limit || limit > OUTPUT_MAX) return Z_STREAM_ERROR;
 ctx->z.next_out = ctx->output; ctx->z.avail_out = limit;
 int result = ctx->encode ? deflate(&ctx->z, ctx->finishing ? Z_FINISH : Z_NO_FLUSH) : inflate(&ctx->z, Z_PARTIAL_FLUSH);
 ctx->produced = limit - ctx->z.avail_out;
 if (result == Z_STREAM_END) ctx->ended = 1;
 return result;
}
void edge_zmeta_destroy(struct edge_metadata *ctx) { if (ctx) { if (ctx->encode) deflateEnd(&ctx->z); else inflateEnd(&ctx->z); free(ctx->input); free(ctx); } }
