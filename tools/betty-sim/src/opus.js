/**
 * Keeps each opusscript instance inside the heap it reserved.
 *
 * Copied from quorum's src/discord/runtime.ts (Apache-2.0, same repository), where the fix was
 * made in #106. See that file for the full incident write-up; the short version: opusscript
 * 0.1.1 builds its scratch views with `HEAPU16.subarray(pointer, pointer + length)`, so the view's
 * byteOffset is `2 * pointer`, while the C binding is handed that byteOffset and `_malloc`
 * reserved `[pointer, pointer + length)`. Several live instances then overlap, and a corrupted
 * libopus decoder aborts the shared Emscripten module. Re-index both views by half so their
 * byteOffset is the pointer `_malloc` returned.
 */
export function confineOpusBuffers(instance) {
  const pointers = [
    instance.inPCMPointer,
    instance.inPCMLength,
    instance.outPCMPointer,
    instance.outPCMLength,
  ];
  if (!pointers.every((n) => Number.isInteger(n) && n > 0)) return;
  if (instance.inPCM.buffer !== instance.outPCM.buffer) return;
  // A future opusscript that already bases the view on the reservation needs no correction.
  if (instance.inPCM.byteOffset === instance.inPCMPointer) return;
  if (instance.inPCM.byteOffset !== instance.inPCMPointer * 2) return;
  const heap = instance.inPCM.buffer;
  if (heap.byteLength < instance.outPCMPointer + instance.outPCMLength) return;
  const half = (n) => n >> 1;
  const u16 = new Uint16Array(heap);
  instance.inPCM = u16.subarray(
    half(instance.inPCMPointer),
    half(instance.inPCMPointer) + half(instance.inPCMLength),
  );
  instance.outPCM = u16.subarray(
    half(instance.outPCMPointer),
    half(instance.outPCMPointer) + half(instance.outPCMLength),
  );
}
