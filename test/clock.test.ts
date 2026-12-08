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

test('mide jitter, pérdidas y desorden con la secuencia RTP', () => {
  const clock = new MediaClock(() => {}, () => {}, { prebuffer: 1 });
  clock.pushReceived(frame(1), 0, { seq: 10, timestamp: 0 });
  clock.pushReceived(frame(2), 20, { seq: 11, timestamp: 160 });
  clock.pushReceived(frame(3), 80, { seq: 13, timestamp: 480 }); // falta la 12 y llega 20 ms tarde
  clock.pushReceived(frame(4), 81, { seq: 12, timestamp: 320 }); // la 12, desordenada
  assert.equal(clock.stats.lost, 1);
  assert.equal(clock.stats.reordered, 1);
  assert.equal(clock.stats.jitterMs, 1.3); // 20 ms / 16
});

test('estima los cortes del altavoz cuando se acaba el colchón', () => {
  const clock = new MediaClock(() => {}, () => {}, { prebuffer: 2 });
  clock.pushReceived(frame(1), 0);
  clock.pushReceived(frame(2), 20); // empieza a sonar con 40 ms
  clock.pushReceived(frame(3), 40); // a tiempo: quedan 40 ms
  clock.pushReceived(frame(4), 150); // 110 ms sin nada: 70 ms de silencio
  assert.equal(clock.stats.underruns, 1);
  assert.equal(clock.stats.underrunMs, 70);
  assert.equal(clock.stats.startUnderruns, 1);
  clock.pushReceived(frame(5), 170);
  assert.equal(clock.stats.underruns, 1);
});
