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

test('la reproducción espera el colchón, y tras vaciarse mete silencio y vuelve a esperar', () => {
  const played: number[] = [];
  const clock = new MediaClock(() => {}, (pcm) => played.push(pcm[0]!), { prebuffer: 2 });
  clock.pushReceived(frame(1));
  clock.tick();
  assert.deepEqual(played, []);
  clock.pushReceived(frame(2));
  clock.tick();
  clock.tick();
  clock.tick();
  assert.deepEqual(played, [1, 2, 0]);
  assert.equal(clock.underruns, 1);
});

test('trocea paquetes de 30 ms en bloques de 20 ms y limita la cola', () => {
  const played: number[] = [];
  const clock = new MediaClock(() => {}, (pcm) => played.push(pcm.length), { prebuffer: 1, maxQueue: 2 });
  clock.pushReceived(Buffer.alloc(480));
  clock.pushReceived(Buffer.alloc(480)); // 960 bytes = 3 bloques; la cola máxima es 2
  assert.equal(clock.dropped, 1);
  clock.tick();
  assert.deepEqual(played, [320]);
});
