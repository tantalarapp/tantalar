/** The compiled module of yenc-simd.c. That file has the build command. */
const MODULE = "AGFzbQEAAAABCgJgAAF/YAF/AX8DBAMAAAEFAwEACQckBAZtZW1vcnkCAAVpbnB1dAAABm91dHB1dAABBmRlY29kZQACCuUCAwUAQYAICwYAQYCIEAvVAgIFfwF7AkAgAEEATA0AA0ACQAJAAkACQAJAIAAgAWtBEEgEQCABIQMgAiEEDAELIAJBgIgQaiABQYAIav0AAAAiBv0M1tbW1tbW1tbW1tbW1tbW1v1u/QsAACAG/Qw9PT09PT09PT09PT09PT09/SMgBv0MDQ0NDQ0NDQ0NDQ0NDQ0NDf0jIAb9DAoKCgoKCgoKCgoKCgoKCgr9I/1Q/VAiBv1TRQ0BIAEgBv1kaCIBaiEDIAEgAmoiBCECCyADQQFqIQEgA0GACGotAAAiBUEKaw4EAwICAwELIAFBEGohASACQRBqIQIMAgsgBUE9Rw0AIAAgAUYEQCAEQYCAgIAEciECDAQLQX8hAgJAIAFBgAhqLQAAIgFBCmsOBAQAAAQACyABQUBqIQUgA0ECaiEBCyAEQYCIEGogBUEqazoAACAEQQFqIQILIAAgAUoNAAsLIAILAJ0BD3RhcmdldF9mZWF0dXJlcwkrD211dGFibGUtZ2xvYmFscysTbm9udHJhcHBpbmctZnB0b2ludCsHc2ltZDEyOCsLYnVsay1tZW1vcnkrCHNpZ24tZXh0Kw9yZWZlcmVuY2UtdHlwZXMrCm11bHRpdmFsdWUrD2J1bGstbWVtb3J5LW9wdCsWY2FsbC1pbmRpcmVjdC1vdmVybG9uZw==";
const CHUNK = 256 * 1024;
/** The chunk ends with an escape that is not decoded. */
const ESCAPE_LEFT = 0x40000000;

/** The part of the WebAssembly API that is used here. The type packages only have it for browsers. */
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object) => { readonly exports: object };
};
interface Exports {
  readonly memory: { readonly buffer: ArrayBuffer };
  input(): number;
  output(): number;
  decode(length: number): number;
}

type Decoder = (source: Buffer, start: number, end: number, target: Buffer, offset: number) => number;

function load(): Decoder | null {
  let wasm: Exports;
  try {
    wasm = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(MODULE, "base64"))).exports as Exports;
  } catch {
    // An old processor has no SIMD.
    return null;
  }
  const input = new Uint8Array(wasm.memory.buffer, wasm.input(), CHUNK);
  const output = new Uint8Array(wasm.memory.buffer, wasm.output(), CHUNK);
  return (source, start, end, target, offset) => {
    while (start < end) {
      const length = Math.min(CHUNK, end - start);
      input.set(source.subarray(start, start + length));
      const result = wasm.decode(length);
      const escapeLeft = result >= ESCAPE_LEFT;
      if (result < 0 || (escapeLeft && start + length === end)) throw new Error("invalid truncated yEnc escape");
      const written = escapeLeft ? result - ESCAPE_LEFT : result;
      target.set(output.subarray(0, written), offset);
      offset += written;
      start += escapeLeft ? length - 1 : length;
    }
    return offset;
  };
}

/** Decodes the data lines of a yEnc article. Null when this processor cannot do it. */
export const decodeYencSimd = load();
