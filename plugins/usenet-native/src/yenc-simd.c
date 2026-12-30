// Decodes yEnc data 16 bytes at a time. yenc-simd.ts holds the compiled module. Build it again after a change:
//   clang --target=wasm32 -O3 -msimd128 -nostdlib -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=1024 \
//     -o yenc.wasm yenc-simd.c && base64 -w0 yenc.wasm
#include <wasm_simd128.h>

#define CHUNK 262144
#define EXPORT(name) __attribute__((export_name(name)))

// A store can write up to 15 bytes after the last decoded byte.
static unsigned char input[CHUNK];
static unsigned char output[CHUNK + 16];

EXPORT("input") unsigned char *input_address(void) { return input; }
EXPORT("output") unsigned char *output_address(void) { return output; }

// Returns the count of decoded bytes, or -1 for an escape before a line end.
// An escape in the last byte is not decoded. Bit 30 of the result then says that it is left.
EXPORT("decode") int decode(int length) {
  const v128_t escape = wasm_i8x16_splat('='), cr = wasm_i8x16_splat('\r'), lf = wasm_i8x16_splat('\n');
  const v128_t shift = wasm_i8x16_splat(42);
  int i = 0, out = 0;
  while (i < length) {
    if (length - i >= 16) {
      v128_t block = wasm_v128_load(input + i);
      v128_t control = wasm_v128_or(wasm_i8x16_eq(block, escape), wasm_v128_or(wasm_i8x16_eq(block, cr), wasm_i8x16_eq(block, lf)));
      wasm_v128_store(output + out, wasm_i8x16_sub(block, shift));
      if (!wasm_v128_any_true(control)) { i += 16; out += 16; continue; }
      int plain = __builtin_ctz(wasm_i8x16_bitmask(control));
      i += plain;
      out += plain;
    }
    unsigned char c = input[i++];
    if (c == '\r' || c == '\n') continue;
    if (c == '=') {
      if (i == length) return out | 0x40000000;
      c = input[i++];
      if (c == '\r' || c == '\n') return -1;
      c -= 64;
    }
    output[out++] = c - 42;
  }
  return out;
}
