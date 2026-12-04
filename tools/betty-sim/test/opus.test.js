import assert from "node:assert/strict";
import test from "node:test";
import { confineOpusBuffers } from "../src/opus.js";

/**
 * opusscript 0.1.1 builds its views with `HEAPU16.subarray(pointer, pointer + length)`, which
 * leaves a byteOffset of 2 * pointer. `buggy: false` models a future build that already bases the
 * view on the reservation.
 */
function fakeInstance({ pointer, length, outPointer, outLength, buggy = true }) {
  const heap = new ArrayBuffer(256);
  const u16 = new Uint16Array(heap);
  const view = (p, l) =>
    buggy ? u16.subarray(p, p + l) : u16.subarray(p >> 1, (p >> 1) + (l >> 1));
  return {
    inPCM: view(pointer, length),
    outPCM: view(outPointer, outLength),
    inPCMPointer: pointer,
    inPCMLength: length,
    outPCMPointer: outPointer,
    outPCMLength: outLength,
  };
}

test("re-indexes both views onto the pointer _malloc returned", () => {
  const instance = fakeInstance({ pointer: 4, length: 8, outPointer: 20, outLength: 8 });
  assert.equal(instance.inPCM.byteOffset, 8);
  confineOpusBuffers(instance);
  assert.equal(instance.inPCM.byteOffset, 4);
  assert.equal(instance.inPCM.length, 4);
  assert.equal(instance.outPCM.byteOffset, 20);
  assert.equal(instance.outPCM.length, 4);
});

test("leaves an already-correct instance alone", () => {
  const instance = fakeInstance({
    pointer: 4,
    length: 8,
    outPointer: 20,
    outLength: 8,
    buggy: false,
  });
  const before = instance.inPCM;
  confineOpusBuffers(instance);
  assert.equal(instance.inPCM, before);
});

test("no-ops on pointers it does not understand", () => {
  const zero = fakeInstance({ pointer: 4, length: 8, outPointer: 20, outLength: 8 });
  zero.inPCMPointer = 0;
  confineOpusBuffers(zero);
  assert.equal(zero.inPCM.byteOffset, 8);

  const split = fakeInstance({ pointer: 4, length: 8, outPointer: 20, outLength: 8 });
  split.outPCM = new Uint16Array(8).subarray(10, 14);
  confineOpusBuffers(split);
  assert.equal(split.inPCM.byteOffset, 8);
});
