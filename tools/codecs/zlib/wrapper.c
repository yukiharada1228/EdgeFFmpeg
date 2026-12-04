/* Original EdgeFFmpeg streaming ABI. zlib is separately licensed. */
#include <stdlib.h>
#include <stdint.h>
#include <zlib.h>
#define OUTPUT_BYTES 4096
#define MAX_ROW_BYTES 1048576
struct edge_deflater { z_stream stream; unsigned char *input; unsigned char output[OUTPUT_BYTES]; unsigned capacity, produced; int active, finished, reset_output; };
unsigned edge_zlib_abi(void) { return 1; }
void *edge_zlib_create(int level, unsigned capacity) {
 if (level < -1 || level > 9 || !capacity || capacity > MAX_ROW_BYTES) return NULL;
 struct edge_deflater *ctx = calloc(1, sizeof(*ctx));
 if (!ctx) return NULL;
 ctx->input = malloc(capacity);
 if (!ctx->input) { free(ctx); return NULL; }
 ctx->capacity = capacity;
 if (deflateInit2(&ctx->stream, level, Z_DEFLATED, 15, 8, Z_DEFAULT_STRATEGY) != Z_OK) { free(ctx->input); free(ctx); return NULL; }
 ctx->stream.next_out = ctx->output; ctx->stream.avail_out = OUTPUT_BYTES;
 return ctx;
}
void *edge_zlib_input(struct edge_deflater *ctx) { return ctx->input; }
void *edge_zlib_output(struct edge_deflater *ctx) { return ctx->output; }
unsigned edge_zlib_produced(struct edge_deflater *ctx) { return ctx->produced; }
unsigned edge_zlib_remaining(struct edge_deflater *ctx) { return ctx->stream.avail_in; }
int edge_zlib_begin(struct edge_deflater *ctx, unsigned length, int finish) {
 if (ctx->active || ctx->finished || length > ctx->capacity || (finish != 0 && finish != 1) || (finish && length)) return Z_STREAM_ERROR;
 ctx->stream.next_in = ctx->input; ctx->stream.avail_in = length;
 ctx->active = finish ? 2 : 1; return Z_OK;
}
int edge_zlib_step(struct edge_deflater *ctx) {
 if (!ctx->active || ctx->finished) return Z_STREAM_ERROR;
 if (ctx->reset_output) { ctx->stream.next_out = ctx->output; ctx->stream.avail_out = OUTPUT_BYTES; ctx->reset_output = 0; }
 ctx->produced = 0;
 int result = deflate(&ctx->stream, ctx->active == 2 ? Z_FINISH : Z_NO_FLUSH);
 if (!ctx->stream.avail_out || result == Z_STREAM_END) { ctx->produced = OUTPUT_BYTES - ctx->stream.avail_out; ctx->reset_output = 1; }
 if (result == Z_STREAM_END) { ctx->finished = 1; ctx->active = 0; }
 else if (ctx->active == 1 && !ctx->stream.avail_in) ctx->active = 0;
 return result;
}
void edge_zlib_destroy(struct edge_deflater *ctx) { if (ctx) { deflateEnd(&ctx->stream); free(ctx->input); free(ctx); } }
