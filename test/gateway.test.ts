// Servidor de la pasarela con un teléfono y un audio falsos.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createGateway, type GatewayAudio, type GatewayPhone } from '../src/gateway/server.ts';
import type { CallInfo } from '../src/sip/ua.ts';
import type { PeerState } from '../src/media/webrtc-audio.ts';

const TOKEN = 'secreto-de-prueba';

class FakePhone extends EventEmitter implements GatewayPhone {
  ua: { call: CallInfo | undefined; registered: boolean } = { call: undefined, registered: true };
  recording = false;
  dialed: string[] = [];
  hungUp = 0;
  dial(target: string): CallInfo {
    this.ua.call = { callId: 'c1', direction: 'out', peer: `sip:${target}@x`, state: 'calling', startedAt: new Date() };
    this.dialed.push(target);
    return this.ua.call;
  }
  answer(): void {}
  reject(): void {}
  hangup(): void {
    this.hungUp++;
  }
  setRecording(on: boolean): void {
    this.recording = on;
  }
}

class FakeAudio implements GatewayAudio {
  peerState: PeerState = 'connected';
  private cb: (s: PeerState) => void = () => {};
  async createOffer(): Promise<string> {
    return 'v=0\r\n';
  }
  async acceptAnswer(): Promise<void> {}
  onPeerState(cb: (s: PeerState) => void): void {
    this.cb = cb;
  }
  set(state: PeerState): void {
    this.peerState = state;
    this.cb(state);
  }
}

async function start(t: TestContext, graceMs = 50) {
  const phone = new FakePhone();
  const audio = new FakeAudio();
  // El puerto se conoce tras escuchar: se crea el servidor con un puerto libre buscado antes.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const server = createGateway({ phone, audio, token: TOKEN, port, iceServers: [], iceTransportPolicy: 'all', graceMs });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const request = (path: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: opts.method ?? 'GET',
          headers: { host: `localhost:${port}`, ...opts.headers },
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end(opts.body);
    });
  const post = (action: string, body: unknown, headers: Record<string, string> = {}) =>
    request(`/api/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-gateway-token': TOKEN, ...headers },
    });
  return { phone, audio, port, request, post };
}

test('la página se sirve con CSP estricta y sin el token', async (t) => {
  const { request } = await start(t);
  const res = await request('/');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-security-policy']), /default-src 'none'; script-src 'self'/);
  assert.doesNotMatch(res.text, new RegExp(TOKEN));
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('Host ajeno → 421 (DNS rebinding)', async (t) => {
  const { request } = await start(t);
  const res = await request('/', { headers: { host: 'evil.example:80' } });
  assert.equal(res.status, 421);
});

test('API sin token o con token erróneo → 401', async (t) => {
  const { request, post, phone } = await start(t);
  assert.equal((await request('/api/events')).status, 401);
  assert.equal((await post('dial', { to: '600123456' }, { 'x-gateway-token': 'otro' })).status, 401);
  assert.equal(phone.dialed.length, 0);
});

test('sin JSON → 415; cuerpo enorme → 413', async (t) => {
  const { request } = await start(t);
  const text = await request('/api/dial', { method: 'POST', body: 'to=600123456', headers: { 'x-gateway-token': TOKEN, 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(text.status, 415);
  const big = await request('/api/dial', {
    method: 'POST',
    body: JSON.stringify({ to: 'x'.repeat(70 * 1024) }),
    headers: { 'x-gateway-token': TOKEN, 'content-type': 'application/json' },
  });
  assert.equal(big.status, 413);
});

test('llamar: destino validado, audio conectado y grabación opcional', async (t) => {
  const { post, phone, audio } = await start(t);
  assert.equal((await post('dial', { to: '600 12; DROP' })).status, 400);
  assert.equal((await post('dial', { to: 'sip:a b@c' })).status, 400);
  audio.peerState = 'connecting';
  assert.equal((await post('dial', { to: '600123456' })).status, 409);
  audio.peerState = 'connected';
  const ok = await post('dial', { to: '600 123 456' });
  assert.equal(ok.status, 200);
  assert.deepEqual(phone.dialed, ['600123456']);
  assert.equal(phone.recording, false, 'sin pedirlo no se graba');
  phone.ua.call = undefined;
  await post('dial', { to: '+34600123456', record: true });
  assert.equal(phone.recording, true);
});

test('contestar exige el audio del navegador conectado', async (t) => {
  const { post, audio } = await start(t);
  audio.peerState = 'disconnected';
  assert.equal((await post('answer', {})).status, 409);
});

test('los eventos llegan por el flujo NDJSON', async (t) => {
  const { port, phone } = await start(t);
  const lines: { type: string }[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `localhost:${port}`, 'x-gateway-token': TOKEN } });
  t.after(() => req.destroy());
  await new Promise<void>((resolve) => {
    req.on('response', (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (c: string) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(buf.slice(0, nl)));
          buf = buf.slice(nl + 1);
          if (lines.length === 1) {
            phone.emit('incoming', { callId: 'c2', direction: 'in', peer: 'sip:611222333@x', state: 'incoming', startedAt: new Date() });
          }
          if (lines.length === 2) resolve();
        }
      });
    });
  });
  assert.equal(lines[0]!.type, 'status');
  assert.deepEqual(lines[1], { type: 'incoming', call: { state: 'incoming', direction: 'in', peer: '611222333' } });
});

test('si se cae el navegador en mitad de una llamada se cuelga tras el margen, salvo que vuelva', async (t) => {
  const { phone, audio } = await start(t, 50);
  phone.ua.call = { callId: 'c3', direction: 'out', peer: 'sip:1@x', state: 'active', startedAt: new Date() };
  audio.set('disconnected');
  audio.set('connected');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(phone.hungUp, 0, 'volvió a tiempo');
  audio.set('failed');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(phone.hungUp, 1);
});
