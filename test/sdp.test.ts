import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSdp, parseSdp } from '../src/media/sdp.ts';

// Oferta típica de un SBC: PCMA y telephone-event con payload dinámico 99.
const OFFER = 'v=0\r\no=- 1 1 IN IP4 198.51.100.20\r\ns=-\r\nc=IN IP4 198.51.100.20\r\nt=0 0\r\nm=audio 17684 RTP/AVP 8 99\r\nc=IN IP4 198.51.100.20\r\na=rtpmap:8 PCMA/8000\r\na=rtpmap:99 telephone-event/8000\r\n';

test('parseSdp elige PCMA y detecta telephone-event', () => {
  const m = parseSdp(OFFER);
  assert.deepEqual(m, { address: '198.51.100.20', port: 17684, codec: 'PCMA', payloadType: 8, dtmfPayloadType: 99, direction: 'sendrecv' });
});

test('parseSdp sin códec G.711 devuelve null', () => {
  assert.equal(parseSdp('v=0\r\nc=IN IP4 1.2.3.4\r\nm=audio 1000 RTP/AVP 18\r\na=rtpmap:18 G729/8000\r\n'), null);
});

test('buildSdp: la respuesta lleva solo el códec y el DTMF elegidos', () => {
  const answer = buildSdp({ address: '192.0.2.10', port: 40000, sessionId: '1', version: 1, answerTo: parseSdp(OFFER)! });
  assert.match(answer, /^m=audio 40000 RTP\/AVP 8 99$/m);
  assert.match(answer, /^a=rtpmap:99 telephone-event\/8000$/m);
  const offer = buildSdp({ address: '192.0.2.10', port: 40000, sessionId: '1', version: 1 });
  assert.deepEqual(parseSdp(offer)?.codec, 'PCMA');
});

test('parseSdp rechaza puertos y direcciones no válidos', () => {
  const sdp = (c: string, port: string) => `v=0\r\nc=IN IP4 ${c}\r\nm=audio ${port} RTP/AVP 8\r\n`;
  assert.equal(parseSdp(sdp('198.51.100.20', '99999')), null);
  assert.equal(parseSdp(sdp('198.51.100.20', 'abc')), null);
  assert.equal(parseSdp(sdp('evil.example.com', '4000')), null);
  assert.equal(parseSdp(sdp('198.51.100.20', '4000'))?.port, 4000);
});
