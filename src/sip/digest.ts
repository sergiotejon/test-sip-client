// Autenticación Digest MD5 (RFC 2617) para responder a los 401/407 del servidor.

import { createHash, randomBytes } from 'node:crypto';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

export function parseChallenge(value: string): Record<string, string> {
  const params: Record<string, string> = {};
  const body = value.replace(/^\s*Digest\s+/i, '');
  const re = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;
  for (let m = re.exec(body); m; m = re.exec(body)) params[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? '';
  return params;
}

export function digestAuthorization(opts: {
  challenge: string;
  method: string;
  uri: string;
  username: string;
  password: string;
  nc?: number;
  /** Solo para tests: por defecto es aleatorio. */
  cnonce?: string;
}): string {
  const c = parseChallenge(opts.challenge);
  if (c.algorithm && c.algorithm.toUpperCase() !== 'MD5') {
    throw new Error(`Algoritmo Digest no soportado: ${c.algorithm}`);
  }
  const realm = c.realm ?? '';
  const nonce = c.nonce ?? '';
  const ha1 = md5(`${opts.username}:${realm}:${opts.password}`);
  const ha2 = md5(`${opts.method}:${opts.uri}`);
  const qop = c.qop?.split(',').map((q) => q.trim()).includes('auth') ? 'auth' : undefined;
  const parts = [
    `username="${opts.username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${opts.uri}"`,
    'algorithm=MD5',
  ];
  let response: string;
  if (qop) {
    const nc = (opts.nc ?? 1).toString(16).padStart(8, '0');
    const cnonce = opts.cnonce ?? randomBytes(8).toString('hex');
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }
  parts.push(`response="${response}"`);
  if (c.opaque !== undefined) parts.push(`opaque="${c.opaque}"`);
  return 'Digest ' + parts.join(', ');
}
