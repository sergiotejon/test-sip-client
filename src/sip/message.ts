// Parser y serializador mínimo de mensajes SIP (RFC 3261) sobre UDP.

import { randomBytes } from 'node:crypto';

export type Header = { name: string; value: string };

interface Base {
  headers: Header[];
  body: string;
}

export interface SipRequest extends Base {
  kind: 'request';
  method: string;
  uri: string;
}

export interface SipResponse extends Base {
  kind: 'response';
  status: number;
  reason: string;
}

export type SipMessage = SipRequest | SipResponse;

const COMPACT: Record<string, string> = {
  v: 'via',
  f: 'from',
  t: 'to',
  i: 'call-id',
  m: 'contact',
  l: 'content-length',
  c: 'content-type',
  k: 'supported',
  s: 'subject',
  e: 'content-encoding',
  o: 'event',
  r: 'refer-to',
};

const CANONICAL: Record<string, string> = {
  via: 'Via',
  from: 'From',
  to: 'To',
  'call-id': 'Call-ID',
  cseq: 'CSeq',
  contact: 'Contact',
  'content-length': 'Content-Length',
  'content-type': 'Content-Type',
  'max-forwards': 'Max-Forwards',
  'record-route': 'Record-Route',
  route: 'Route',
  'www-authenticate': 'WWW-Authenticate',
  'proxy-authenticate': 'Proxy-Authenticate',
  'proxy-authorization': 'Proxy-Authorization',
  'service-route': 'Service-Route',
  'user-agent': 'User-Agent',
};

/** Nombres de cabecera en minúsculas y sin forma compacta. */
export function normalizeName(name: string): string {
  const lower = name.trim().toLowerCase();
  return COMPACT[lower] ?? lower;
}

function canonicalName(name: string): string {
  const known = CANONICAL[name];
  if (known) return known;
  return name.replace(/(^|-)([a-z])/g, (_, sep: string, c: string) => sep + c.toUpperCase());
}

export function parse(raw: Buffer | string): SipMessage | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  const sep = text.indexOf('\r\n\r\n');
  const head = sep === -1 ? text : text.slice(0, sep);
  let body = sep === -1 ? '' : text.slice(sep + 4);
  const lines = head.split('\r\n');
  const start = lines.shift();
  if (!start) return null;

  const headers: Header[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1]!.value += ' ' + line.trim();
      continue;
    }
    if (/[\r\n]/.test(line)) return null; // CR o LF sueltos: posible inyección de cabeceras
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: normalizeName(line.slice(0, colon)), value: line.slice(colon + 1).trim() });
  }

  const len = headers.find((h) => h.name === 'content-length');
  if (len) {
    const n = Number.parseInt(len.value, 10);
    if (Number.isFinite(n) && n >= 0) body = Buffer.from(body, 'utf8').subarray(0, n).toString('utf8');
  }

  if (start.startsWith('SIP/2.0 ')) {
    const m = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(start);
    if (!m) return null;
    return { kind: 'response', status: Number(m[1]), reason: m[2] ?? '', headers, body };
  }
  const m = /^([A-Z]+) (\S+) SIP\/2\.0$/.exec(start);
  if (!m) return null;
  return { kind: 'request', method: m[1]!, uri: m[2]!, headers, body };
}

export function serialize(msg: SipMessage): Buffer {
  const start = msg.kind === 'request' ? `${msg.method} ${msg.uri} SIP/2.0` : `SIP/2.0 ${msg.status} ${msg.reason}`;
  const lines = [start];
  for (const h of msg.headers) {
    if (h.name === 'content-length') continue;
    lines.push(`${canonicalName(h.name)}: ${h.value}`);
  }
  lines.push(`Content-Length: ${Buffer.byteLength(msg.body, 'utf8')}`);
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n' + msg.body, 'utf8');
}

/** Divide una cabecera de lista por comas, respetando <...> y "...". */
export function splitList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') depth++;
    else if (!quoted && ch === '>') depth--;
    if (ch === ',' && depth === 0 && !quoted) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const LIST_HEADERS = new Set(['via', 'route', 'record-route', 'service-route', 'contact', 'allow', 'supported']);

export function getHeader(msg: SipMessage, name: string): string | undefined {
  const n = normalizeName(name);
  return msg.headers.find((h) => h.name === n)?.value;
}

/** Todos los valores de una cabecera, desplegando las listas separadas por comas. */
export function getHeaders(msg: SipMessage, name: string): string[] {
  const n = normalizeName(name);
  const values = msg.headers.filter((h) => h.name === n).map((h) => h.value);
  return LIST_HEADERS.has(n) ? values.flatMap(splitList) : values;
}

/** URI de un name-addr: `"Ana" <sip:a@b>;tag=1` → `sip:a@b`. */
export function uriOf(nameAddr: string): string {
  const m = /<([^>]*)>/.exec(nameAddr);
  if (m) return m[1]!;
  return nameAddr.split(';')[0]!.trim();
}

/** Parámetro de cabecera fuera de <...> (p. ej. tag, expires, branch). */
export function headerParam(value: string, param: string): string | undefined {
  const outside = value.includes('>') ? value.slice(value.lastIndexOf('>') + 1) : value.slice(value.indexOf(';'));
  const re = new RegExp(`;\\s*${param}=([^;,\\s]+)`, 'i');
  return re.exec(outside)?.[1];
}

/** Parámetro dentro de una URI (p. ej. expires dentro de <sip:...;expires=60>). */
export function uriParam(uri: string, param: string): string | undefined {
  const re = new RegExp(`;\\s*${param}=([^;>\\s]+)`, 'i');
  return re.exec(uri)?.[1];
}

export function cseqOf(msg: SipMessage): { seq: number; method: string } {
  const [seq, method] = (getHeader(msg, 'cseq') ?? '0 UNKNOWN').split(/\s+/);
  return { seq: Number(seq), method: method ?? 'UNKNOWN' };
}

export function randomToken(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}

export function newBranch(): string {
  return 'z9hG4bK' + randomToken(10);
}

/** Respuesta a una petición, copiando Via, From, To, Call-ID y CSeq. */
export function buildResponse(
  req: SipRequest,
  status: number,
  reason: string,
  opts: { toTag?: string; headers?: Header[]; body?: string } = {},
): SipResponse {
  const headers: Header[] = [];
  for (const h of req.headers) {
    if (h.name === 'via' || h.name === 'from' || h.name === 'call-id' || h.name === 'cseq') headers.push({ ...h });
    if (h.name === 'record-route' && status > 100 && status < 300) headers.push({ ...h });
    if (h.name === 'to') {
      const hasTag = headerParam(h.value, 'tag') !== undefined;
      const value = !hasTag && opts.toTag && status > 100 ? `${h.value};tag=${opts.toTag}` : h.value;
      headers.push({ name: 'to', value });
    }
  }
  headers.push(...(opts.headers ?? []));
  return { kind: 'response', status, reason, headers, body: opts.body ?? '' };
}
