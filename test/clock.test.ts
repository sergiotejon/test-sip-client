import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaClock } from '../src/media/clock.ts';

const frame = (n: number) => Buffer.alloc(320, n);

test('una ráfaga del micrófono sale a un paquete por tick', () => {
  const sent: number[] = [];
  const clock = new MediaClock((pcm) => sent.push(pcm[0]!), () => {});
  for (let i = 1; i <= 5; i++) clock.pushCaptured(frame(i));
  clock.tick();
  clock.tick();
  assert.deepEqual(sent, [1, 2]);
});

test('la recepción acumula el colchón inicial y después pasa directa', () => {
  const played: number[] = [];
  const clock = new MediaClock(() => {}, (pcm) => played.push(pcm[0]!), { prebuffer: 3 });
  clock.pushReceived(frame(1), 0);
  clock.pushReceived(frame(2), 20);
  assert.deepEqual(played, []);
  clock.pushReceived(frame(3), 40);
  assert.deepEqual(played, [1, 2, 3]);
  clock.pushReceived(frame(4), 200);
  assert.deepEqual(played, [1, 2, 3, 4]);
  assert.equal(clock.stats.lateArrivals, 1);
  assert.equal(clock.stats.maxGapMs, 160);
});

test('trocea paquetes de 30 ms en bloques de 20 ms y limita la cola de envío', () => {
  const played: number[] = [];
  const clock = new MediaClock(() => {}, (pcm) => played.push(pcm.length), { prebuffer: 1, maxQueue: 2 });
  clock.pushReceived(Buffer.alloc(480), 0);
  clock.pushReceived(Buffer.alloc(480), 30);
  assert.deepEqual(played, [320, 320, 320]);
  for (let i = 0; i < 3; i++) clock.pushCaptured(frame(i));
  assert.equal(clock.stats.dropped, 1);
});
