import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestAuthorization, parseChallenge } from '../src/sip/digest.ts';

test('parseChallenge lee parámetros con y sin comillas', () => {
  const c = parseChallenge('Digest realm="example.com", nonce="abc", algorithm=MD5, qop="auth,auth-int"');
  assert.equal(c.realm, 'example.com');
  assert.equal(c.nonce, 'abc');
  assert.equal(c.algorithm, 'MD5');
  assert.equal(c.qop, 'auth,auth-int');
});

test('digest con qop=auth: ejemplo de la RFC 2617 §3.5', () => {
  const header = digestAuthorization({
    challenge:
      'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    method: 'GET',
    uri: '/dir/index.html',
    username: 'Mufasa',
    password: 'Circle Of Life',
    cnonce: '0a4f113b',
  });
  assert.match(header, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(header, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
  assert.match(header, /nc=00000001/);
});
