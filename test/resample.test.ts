import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Downsampler16to8 } from '../src/media/resample.ts';

function tone(freq: number, ms: number, amp = 10000): Buffer {
  const n = (16000 * ms) / 1000;
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * amp), i * 2);
  return buf;
}

function rms(pcm: Buffer, skip = 0): number {
  let sum = 0;
  const n = pcm.length >> 1;
  for (let i = skip; i < n; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / (n - skip));
}

test('16→8 kHz deja pasar la voz y corta lo que no cabe en 8 kHz', () => {
  const d = new Downsampler16to8();
  const voice = d.process(tone(1000, 200));
  assert.equal(voice.length, tone(1000, 200).length / 2);
  assert.ok(Math.abs(rms(voice, 40) / rms(tone(1000, 200)) - 1) < 0.05, 'un tono de 1 kHz conserva el nivel');
  d.reset();
  const alias = d.process(tone(6000, 200));
  assert.ok(rms(alias, 40) / rms(tone(6000, 200)) < 0.05, 'un tono de 6 kHz se atenúa (sin aliasing)');
});

test('procesar por bloques da lo mismo que de una vez', () => {
  const signal = tone(700, 100);
  const whole = new Downsampler16to8().process(signal);
  const d = new Downsampler16to8();
  const parts = Buffer.concat([d.process(signal.subarray(0, 640)), d.process(signal.subarray(640, 1920)), d.process(signal.subarray(1920))]);
  assert.deepEqual(parts, whole);
});
