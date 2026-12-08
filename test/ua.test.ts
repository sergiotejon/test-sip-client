// Máquina de estados de UserAgent contra un proxy SIP falso en 127.0.0.1.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { REMOTE_HANGUP, UserAgent, type UaConfig } from '../src/sip/ua.ts';
import { buildResponse, getHeader, headerParam, newBranch, parse, serialize, type SipMessage, type SipRequest } from '../src/sip/message.ts';

const SDP = (codec = 'PCMA', pt = 8) =>
  ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', `m=audio 40000 RTP/AVP ${pt}`, `a=rtpmap:${pt} ${codec}/8000`, 'a=sendrecv', ''].join('\r\n');

async function freePort(): Promise<number> {
  const s = dgram.createSocket('udp4');
  await new Promise<void>((r) => s.bind(0, '127.0.0.1', r));
  const { port } = s.address();
  s.close();
  return port;
}

class FakeProxy {
  readonly socket = dgram.createSocket('udp4');
  private readonly queue: { msg: SipMessage; port: number }[] = [];
  private waiters: (() => void)[] = [];
  uaPort = 0;
  /** Contesta 200 a los REGISTER sin encolarlos (p. ej. la baja al parar). */
  autoRegister = false;

  async bind(address = '127.0.0.1'): Promise<number> {
    this.socket.on('message', (buf, rinfo) => {
      const msg = parse(buf);
      if (!msg) return;
      if (this.autoRegister && msg.kind === 'request' && msg.method === 'REGISTER') {
        this.send(buildResponse(msg, 200, 'OK', { toTag: 'reg', headers: [{ name: 'expires', value: '0' }] }));
        return;
      }
      this.queue.push({ msg, port: rinfo.port });
      for (const w of this.waiters.splice(0)) w();
    });
    await new Promise<void>((r) => this.socket.bind(0, address, r));
    return this.socket.address().port;
  }

  send(msg: SipMessage): void {
    this.socket.send(serialize(msg), this.uaPort, '127.0.0.1');
  }

  /** Siguiente mensaje que cumpla `match`; descarta los que no (retransmisiones incluidas). */
  async next(match: (m: SipMessage) => boolean, ms = 2000): Promise<SipMessage> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.queue.findIndex((q) => match(q.msg));
      if (i >= 0) return this.queue.splice(i, 1)[0]!.msg;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timeout esperando un mensaje SIP');
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  /** true si no llega ningún mensaje que cumpla `match` en `ms`. */
  async none(match: (m: SipMessage) => boolean, ms = 300): Promise<boolean> {
    try {
      await this.next(match, ms);
      return false;
    } catch {
      return true;
    }
  }

  close(): void {
    this.socket.close();
  }
}

const req = (method: string) => (m: SipMessage) => m.kind === 'request' && m.method === method;
const res = (status: number, method?: string) => (m: SipMessage) =>
  m.kind === 'response' && m.status === status && (!method || getHeader(m, 'cseq')?.endsWith(method) === true);

async function setup(t: TestContext): Promise<{ ua: UserAgent; proxy: FakeProxy }> {
  const proxy = new FakeProxy();
  const proxyPort = await proxy.bind();
  const sipPort = await freePort();
  proxy.uaPort = sipPort;
  const cfg: UaConfig = {
    user: '910000000',
    authUser: '910000000',
    domain: 'example.test',
    proxyHost: '127.0.0.1',
    proxyPort,
    localIp: '127.0.0.1',
    sipPort,
    rtpPort: 40002,
    registerExpires: 3600,
    nat: 'off',
    keepaliveSeconds: 0,
    userAgent: 'test',
  };
  const ua = new UserAgent(cfg);
  ua.on('error', () => {});
  t.after(async () => {
    await ua.stop().catch(() => {});
    proxy.close();
  });
  const registered = once(ua, 'registered');
  await ua.start();
  const register = (await proxy.next(req('REGISTER'))) as SipRequest;
  proxy.send(buildResponse(register, 200, 'OK', { toTag: 'reg', headers: [{ name: 'expires', value: '3600' }] }));
  await registered;
  proxy.autoRegister = true;
  return { ua, proxy };
}

/** INVITE entrante como lo mandaría el proxy. */
function incomingInvite(body = SDP()): SipRequest {
  return {
    kind: 'request',
    method: 'INVITE',
    uri: 'sip:910000000@127.0.0.1',
    headers: [
      { name: 'via', value: `SIP/2.0/UDP 127.0.0.1:5999;branch=${newBranch()}` },
      { name: 'from', value: '<sip:600000000@example.test>;tag=caller' },
      { name: 'to', value: '<sip:910000000@example.test>' },
      { name: 'call-id', value: `in-${Math.random()}` },
      { name: 'cseq', value: '1 INVITE' },
      { name: 'contact', value: '<sip:600000000@127.0.0.1:5999>' },
      { name: 'content-type', value: 'application/sdp' },
    ],
    body,
  };
}

/** Petición dentro del diálogo de una llamada entrante (la etiqueta To es la nuestra). */
function inDialog(invite: SipRequest, method: string, localTag: string, seq: number): SipRequest {
  return {
    kind: 'request',
    method,
    uri: 'sip:910000000@127.0.0.1',
    headers: [
      { name: 'via', value: `SIP/2.0/UDP 127.0.0.1:5999;branch=${newBranch()}` },
      { name: 'from', value: getHeader(invite, 'from')! },
      { name: 'to', value: `${getHeader(invite, 'to')!};tag=${localTag}` },
      { name: 'call-id', value: getHeader(invite, 'call-id')! },
      { name: 'cseq', value: `${seq} ${method}` },
    ],
    body: '',
  };
}

test('saliente: calling → early → active → ended al colgar el otro extremo', async (t) => {
  const { ua, proxy } = await setup(t);
  const call = ua.dial('600000000');
  assert.equal(call.state, 'calling');
  const invite = (await proxy.next(req('INVITE'))) as SipRequest;
  assert.match(invite.uri, /^sip:600000000@example\.test$/);

  const progress = once(ua, 'progress');
  proxy.send(buildResponse(invite, 180, 'Ringing', { toTag: 'callee' }));
  await progress;
  assert.equal(ua.call?.state, 'early');

  const answered = once(ua, 'answered');
  const media = once(ua, 'media');
  proxy.send(
    buildResponse(invite, 200, 'OK', {
      toTag: 'callee',
      headers: [{ name: 'contact', value: '<sip:600000000@127.0.0.1:5999>' }, { name: 'content-type', value: 'application/sdp' }],
      body: SDP(),
    }),
  );
  await answered;
  const [, remote] = await media;
  assert.equal(remote.codec, 'PCMA');
  assert.equal(ua.call?.state, 'active');
  await proxy.next(req('ACK'));

  // BYE del otro extremo
  const bye: SipRequest = {
    kind: 'request',
    method: 'BYE',
    uri: 'sip:910000000@127.0.0.1',
    headers: [
      { name: 'via', value: `SIP/2.0/UDP 127.0.0.1:5999;branch=${newBranch()}` },
      { name: 'from', value: '<sip:600000000@example.test>;tag=callee' },
      { name: 'to', value: `${getHeader(invite, 'from')!}` },
      { name: 'call-id', value: getHeader(invite, 'call-id')! },
      { name: 'cseq', value: '1 BYE' },
    ],
    body: '',
  };
  const ended = once(ua, 'ended');
  proxy.send(bye);
  const [, reason] = await ended;
  assert.equal(reason, REMOTE_HANGUP);
  await proxy.next(res(200, 'BYE'));
  assert.equal(ua.call, undefined); // al terminar, el UA queda libre para otra llamada
});

test('saliente: colgar mientras suena envía CANCEL y termina', async (t) => {
  const { ua, proxy } = await setup(t);
  ua.dial('600000000');
  const invite = (await proxy.next(req('INVITE'))) as SipRequest;
  proxy.send(buildResponse(invite, 180, 'Ringing', { toTag: 'callee' }));
  await once(ua, 'progress');
  const ended = once(ua, 'ended');
  ua.hangup();
  const [, reason] = await ended;
  assert.equal(reason, 'cancelada');
  const cancel = (await proxy.next(req('CANCEL'))) as SipRequest;
  assert.equal(getHeader(cancel, 'call-id'), getHeader(invite, 'call-id'));
});

test('saliente: una segunda llamada con otra en curso se rechaza', async (t) => {
  const { ua, proxy } = await setup(t);
  ua.dial('600000000');
  await proxy.next(req('INVITE'));
  assert.throws(() => ua.dial('600000001'), /Ya hay una llamada/);
});

test('saliente: un destino no válido se rechaza sin enviar nada', async (t) => {
  const { ua, proxy } = await setup(t);
  assert.throws(() => ua.dial('sip:sin-arroba'), /no válido/);
  assert.ok(await proxy.none(req('INVITE')));
});

test('saliente: los saltos de línea del destino no inyectan cabeceras', async (t) => {
  const { ua, proxy } = await setup(t);
  ua.dial('600000000\r\nX-Injected: 1');
  const invite = (await proxy.next(req('INVITE'))) as SipRequest;
  assert.equal(getHeader(invite, 'x-injected'), undefined);
  assert.doesNotMatch(invite.uri, /[\r\n ]/);
});

test('entrante: incoming → active al contestar; colgar envía BYE', async (t) => {
  const { ua, proxy } = await setup(t);
  const incoming = once(ua, 'incoming');
  const invite = incomingInvite();
  proxy.send(invite);
  const [call] = await incoming;
  assert.equal(call.state, 'incoming');
  assert.equal(call.peer, 'sip:600000000@example.test');
  await proxy.next(res(100));
  const ringing = await proxy.next(res(180));
  const localTag = headerParam(getHeader(ringing, 'to')!, 'tag')!;

  const media = once(ua, 'media');
  ua.answer();
  assert.equal(ua.call?.state, 'active');
  await media;
  const ok = await proxy.next(res(200, 'INVITE'));
  assert.match(ok.body, /m=audio 40002 RTP\/AVP 8/);
  proxy.send(inDialog(invite, 'ACK', localTag, 1));

  const ended = once(ua, 'ended');
  ua.hangup();
  assert.equal((await ended)[1], 'colgaste');
  await proxy.next(req('BYE'));
});

test('entrante: rechazar responde 486', async (t) => {
  const { ua, proxy } = await setup(t);
  const incoming = once(ua, 'incoming');
  proxy.send(incomingInvite());
  await incoming;
  const ended = once(ua, 'ended');
  ua.reject();
  assert.equal((await ended)[1], 'rechazada');
  await proxy.next(res(486));
});

test('entrante: el llamante cancela antes de contestar → 200 al CANCEL y 487 al INVITE', async (t) => {
  const { ua, proxy } = await setup(t);
  const incoming = once(ua, 'incoming');
  const invite = incomingInvite();
  proxy.send(invite);
  await incoming;
  const ended = once(ua, 'ended');
  const cancel: SipRequest = { ...invite, method: 'CANCEL', headers: invite.headers.map((h) => (h.name === 'cseq' ? { name: 'cseq', value: '1 CANCEL' } : h)), body: '' };
  proxy.send(cancel);
  assert.equal((await ended)[1], 'el llamante colgó antes de contestar');
  await proxy.next(res(200, 'CANCEL'));
  await proxy.next(res(487, 'INVITE'));
});

test('entrante: ocupado con otra llamada → 486 sin evento', async (t) => {
  const { ua, proxy } = await setup(t);
  const incoming = once(ua, 'incoming');
  proxy.send(incomingInvite());
  await incoming;
  let second = false;
  ua.on('incoming', () => (second = true));
  proxy.send(incomingInvite());
  await proxy.next(res(486));
  assert.equal(second, false);
});

test('entrante: SDP sin G.711 → 488 y ninguna llamada', async (t) => {
  const { ua, proxy } = await setup(t);
  let rang = false;
  ua.on('incoming', () => (rang = true));
  proxy.send(incomingInvite(SDP('opus', 111)));
  await proxy.next(res(488));
  assert.equal(rang, false);
  assert.equal(ua.call, undefined);
});

test('peticiones que no vienen del proxy se ignoran sin responder', async (t) => {
  const { ua, proxy } = await setup(t);
  const intruder = dgram.createSocket('udp4');
  await new Promise<void>((r) => intruder.bind(0, '127.0.0.2', r));
  t.after(() => intruder.close());
  const replies: SipMessage[] = [];
  intruder.on('message', (buf) => replies.push(parse(buf)!));
  let rang = false;
  ua.on('incoming', () => (rang = true));
  intruder.send(serialize(incomingInvite()), proxy.uaPort, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(rang, false);
  assert.equal(replies.length, 0);
});

test('BYE de un diálogo desconocido → 481', async (t) => {
  const { proxy } = await setup(t);
  proxy.send(inDialog(incomingInvite(), 'BYE', 'nope', 2));
  await proxy.next(res(481, 'BYE'));
});
