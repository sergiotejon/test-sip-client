import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, linearToAlaw, linearToUlaw } from '../src/media/g711.ts';

test('A-law: valores conocidos', () => {
  assert.equal(linearToAlaw(0), 0xd5);
  assert.equal(linearToAlaw(-1), 0x55);
  assert.equal(linearToAlaw(32767), 0xaa);
});

test('µ-law: valores conocidos', () => {
  assert.equal(linearToUlaw(0), 0xff);
  assert.equal(linearToUlaw(32767), 0x80);
});

for (const codec of ['PCMA', 'PCMU'] as const) {
  test(`${codec}: ida y vuelta con error pequeño`, () => {
    const pcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 12000), i * 2);
    const back = decode(codec, encode(codec, pcm));
    assert.equal(back.length, 320);
    for (let i = 0; i < 160; i++) {
      const a = pcm.readInt16LE(i * 2);
      const b = back.readInt16LE(i * 2);
      assert.ok(Math.abs(a - b) <= Math.max(16, Math.abs(a) * 0.07), `muestra ${i}: ${a} vs ${b}`);
    }
  });
}
