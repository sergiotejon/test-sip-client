import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameRms, isEcho, samplesToMs, speechSpans } from '../src/record/vad.ts';

const RATE = 16000;
/** PCM con tono (voz simulada) en los tramos dados, en segundos. */
function pcm(seconds: number, voiced: [number, number][], amp = 6000): Buffer {
  const buf = Buffer.alloc(seconds * RATE * 2);
  for (const [a, b] of voiced) {
    for (let i = a * RATE; i < b * RATE; i++) buf.writeInt16LE(Math.round(Math.sin(i / 7) * amp * (0.6 + 0.4 * Math.sin(i / 900))), i * 2);
  }
  return buf;
}

test('speechSpans devuelve la hora real de cada tramo con voz', () => {
  const spans = speechSpans(pcm(10, [[1, 2], [6, 7.5]]));
  assert.equal(spans.length, 2);
  assert.ok(Math.abs(samplesToMs(spans[0]!.start) - 800) <= 40); // 1 s menos 200 ms de margen
  assert.ok(Math.abs(samplesToMs(spans[1]!.start) - 5800) <= 40);
  assert.ok(Math.abs(samplesToMs(spans[1]!.end) - 7700) <= 40);
});

test('speechSpans une pausas cortas y descarta ruidos breves', () => {
  assert.equal(speechSpans(pcm(5, [[1, 1.5], [1.8, 2.5]])).length, 1);
  assert.equal(speechSpans(pcm(5, [[1, 1.1]])).length, 0);
  assert.equal(speechSpans(Buffer.alloc(RATE * 4)).length, 0);
});

test('isEcho detecta el eco retrasado del otro canal y no la voz propia', () => {
  const remote = pcm(10, [[1, 3]]);
  const echo = pcm(10, [[1.3, 3.3]], 2000); // la voz remota, 300 ms después y más baja
  const own = pcm(10, [[6, 8]]);
  const r = frameRms(remote);
  const echoSpan = speechSpans(echo)[0]!;
  const ownSpan = speechSpans(own)[0]!;
  assert.equal(isEcho(echoSpan, frameRms(echo), r), true);
  assert.equal(isEcho(ownSpan, frameRms(own), r), false);
});
