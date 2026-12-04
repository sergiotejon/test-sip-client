import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildResponse, getHeader, getHeaders, headerParam, parse, serialize, uriOf } from '../src/sip/message.ts';

// Datos de ejemplo: dominios example.* y direcciones de documentación (RFC 5737).
const INVITE = [
  'INVITE sip:alice-0x1@192.0.2.10:5062 SIP/2.0',
  'Via: SIP/2.0/UDP 198.51.100.1:5070;branch=z9hG4bKaaa',
  'Via: SIP/2.0/UDP 198.51.100.2;branch=z9hG4bKbbb, SIP/2.0/UDP 198.51.100.3;branch=z9hG4bKccc',
  'Record-Route: <sip:198.51.100.1:5070;lr>',
  'f: <sip:+34900000001@198.51.100.9;user=phone>;tag=abc',
  't: <sip:alice@example.com>',
  'i: call-1',
  'CSeq: 7 INVITE',
  'm: <sip:198.51.100.1:5070;endpoint=x>',
  'Content-Type: application/sdp',
  'Content-Length: 4',
  '',
  'v=0\r\nbasura',
].join('\r\n');

test('parse: cabeceras compactas, listas y cuerpo según Content-Length', () => {
  const msg = parse(INVITE);
  assert.ok(msg && msg.kind === 'request');
  assert.equal(msg.method, 'INVITE');
  assert.equal(getHeader(msg, 'from'), '<sip:+34900000001@198.51.100.9;user=phone>;tag=abc');
  assert.equal(getHeaders(msg, 'via').length, 3);
  assert.equal(msg.body, 'v=0\r');
  assert.equal(headerParam(getHeader(msg, 'from')!, 'tag'), 'abc');
  assert.equal(uriOf(getHeader(msg, 'contact')!), 'sip:198.51.100.1:5070;endpoint=x');
});

test('buildResponse copia Via en orden, añade tag y Record-Route en 2xx', () => {
  const req = parse(INVITE);
  assert.ok(req && req.kind === 'request');
  const res = buildResponse(req, 200, 'OK', { toTag: 'zz' });
  const again = parse(serialize(res));
  assert.ok(again && again.kind === 'response');
  assert.equal(again.status, 200);
  assert.equal(getHeaders(again, 'via').length, 3);
  assert.match(getHeaders(again, 'via')[0]!, /z9hG4bKaaa/);
  assert.equal(headerParam(getHeader(again, 'to')!, 'tag'), 'zz');
  assert.equal(getHeader(again, 'record-route'), '<sip:198.51.100.1:5070;lr>');
  assert.equal(getHeader(again, 'content-length'), '0');
  assert.equal(headerParam(getHeader(buildResponse(req, 100, 'Trying', { toTag: 'zz' }), 'to')!, 'tag'), undefined);
});

test('respuesta a REGISTER con varios Contact, Service-Route y received/rport', () => {
  const raw = [
    'SIP/2.0 200 OK',
    'Via: SIP/2.0/UDP 192.0.2.10:5062;received=203.0.113.7;branch=z9hG4bKx;rport=40123',
    'CSeq: 2 REGISTER',
    'Contact: <sip:alice@203.0.113.50:5070>;expires=3198',
    'Contact: <sip:alice@192.0.2.10:5062;transport=udp>;expires=70',
    'Service-Route: <sip:alice@198.51.100.1:5070;transport=udp;lr>',
    '',
    '',
  ].join('\r\n');
  const res = parse(raw);
  assert.ok(res && res.kind === 'response');
  const mine = getHeaders(res, 'contact').find((c) => uriOf(c).includes('@192.0.2.10:5062'));
  assert.equal(headerParam(mine!, 'expires'), '70');
  assert.deepEqual(getHeaders(res, 'service-route'), ['<sip:alice@198.51.100.1:5070;transport=udp;lr>']);
  const via = getHeaders(res, 'via')[0]!;
  assert.equal(headerParam(via, 'received'), '203.0.113.7');
  assert.equal(headerParam(via, 'rport'), '40123');
});

test('parse rechaza cabeceras con LF suelto (inyección)', () => {
  const raw = 'INVITE sip:a@example.com SIP/2.0\r\nContact: <sip:a@b SIP/2.0\nRoute: <sip:evil>\r\nCall-ID: x\r\n\r\n';
  assert.equal(parse(raw), null);
});
