// Servidor HTTP local de la pasarela: sirve la página de prueba y traduce sus órdenes al teléfono.
// Pensado para usarse en el mismo equipo (127.0.0.1). Protecciones, porque puede hacer llamadas:
// - Token aleatorio en cada arranque. La página lo lee del fragmento de la URL (no viaja en
//   peticiones ni queda en logs) y lo manda en una cabecera; sin él, 401.
// - Cabecera Host limitada a localhost / 127.0.0.1 con nuestro puerto, contra DNS rebinding.
// - Sin cabeceras CORS: otra web no puede leer respuestas ni mandar la cabecera del token.
// - Cuerpos JSON de 64 KiB como máximo y destinos validados.
// - CSP estricta en la página; nada se interpreta como HTML.

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { CallInfo } from '../sip/ua.ts';
import type { PeerState } from '../media/webrtc-audio.ts';
import { APP_CSS, APP_JS, INDEX_HTML } from './page.ts';

const MAX_BODY = 64 * 1024;
/** Número E.164 o nacional (con + opcional) o URI SIP sin espacios. */
const TARGET = /^(\+?\d{3,15}|sip:[^\s@<>"]{1,64}@[^\s@<>"]{1,255})$/;
/** Si se cae la conexión con el navegador en mitad de una llamada, se cuelga tras este margen. */
export const PEER_GRACE_MS = 20_000;

/** Lo que la pasarela necesita del teléfono (Phone lo cumple). */
export interface GatewayPhone extends EventEmitter {
  readonly ua: { readonly call: CallInfo | undefined; readonly registered: boolean };
  readonly recording: boolean;
  dial(target: string): CallInfo;
  answer(): void;
  reject(): void;
  hangup(): void;
  setRecording(on: boolean): void;
}

/** Lo que la pasarela necesita del audio WebRTC (WebRtcAudio lo cumple). */
export interface GatewayAudio {
  readonly peerState: PeerState;
  createOffer(): Promise<string>;
  acceptAnswer(sdp: string): Promise<void>;
  onPeerState(cb: (state: PeerState) => void): void;
}

export interface GatewayOptions {
  phone: GatewayPhone;
  audio: GatewayAudio;
  token: string;
  /** Puerto en el que escucha (para validar la cabecera Host). */
  port: number;
  /** Servidores ICE para el navegador (el mismo TURN que usa la pasarela). */
  iceServers: { urls: string | string[]; username?: string; credential?: string }[];
  iceTransportPolicy: 'all' | 'relay';
  graceMs?: number;
}

type Event = Record<string, unknown> & { type: string };

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const peerOf = (call: CallInfo) => call.peer.replace(/^sip:/, '').replace(/@.*$/, '').replace(/[\x00-\x1f\x7f]/g, '');

export function createGateway(opts: GatewayOptions): http.Server {
  const { phone, audio } = opts;
  const graceMs = opts.graceMs ?? PEER_GRACE_MS;
  const streams = new Set<http.ServerResponse>();
  const tokenBuf = Buffer.from(opts.token);
  const allowedHosts = new Set([`localhost:${opts.port}`, `127.0.0.1:${opts.port}`]);
  let graceTimer: NodeJS.Timeout | undefined;

  const broadcast = (ev: Event) => {
    const line = JSON.stringify(ev) + '\n';
    for (const res of streams) res.write(line);
  };
  const callView = (call: CallInfo | undefined) =>
    call && { state: call.state, direction: call.direction, peer: peerOf(call), answeredAt: call.answeredAt?.toISOString() };
  const snapshot = (): Event => ({
    type: 'status',
    registered: phone.ua.registered,
    peer: audio.peerState,
    call: callView(phone.ua.call),
    recording: phone.recording,
  });

  phone.on('registered', () => broadcast(snapshot()));
  phone.on('register-failed', (reason: string) => broadcast({ type: 'register-failed', reason }));
  phone.on('incoming', (call: CallInfo) => broadcast({ type: 'incoming', call: callView(call) }));
  phone.on('progress', (call: CallInfo, status: number) => broadcast({ type: 'progress', status, call: callView(call) }));
  phone.on('answered', (call: CallInfo) => broadcast({ type: 'answered', call: callView(call) }));
  phone.on('ended', (call: CallInfo, reason: string) => {
    clearTimeout(graceTimer);
    broadcast({ type: 'ended', reason, call: callView(call) });
  });
  phone.on('recording', (on: boolean) => broadcast({ type: 'recording', on }));
  phone.on('recorded', () => broadcast({ type: 'recorded' }));
  phone.on('error', (err: Error) => broadcast({ type: 'error', message: err.message }));

  audio.onPeerState((state) => {
    broadcast({ type: 'peer', state });
    const active = phone.ua.call && phone.ua.call.state !== 'ended';
    if (state === 'connected') clearTimeout(graceTimer);
    else if (active && (state === 'disconnected' || state === 'failed' || state === 'closed')) {
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => {
        if (audio.peerState !== 'connected' && phone.ua.call) phone.hangup();
      }, graceMs);
    }
  });

  const authorized = (req: http.IncomingMessage) => {
    const got = Buffer.from(String(req.headers['x-gateway-token'] ?? ''));
    return got.length === tokenBuf.length && timingSafeEqual(got, tokenBuf);
  };

  async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Se espera JSON');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'Cuerpo demasiado grande');
      chunks.push(chunk as Buffer);
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'JSON no válido');
    }
  }

  const actions: Record<string, (b: Record<string, unknown>) => Promise<unknown> | unknown> = {
    session: async () => ({ sdp: await audio.createOffer(), iceServers: opts.iceServers, iceTransportPolicy: opts.iceTransportPolicy }),
    answer_sdp: async (b) => {
      if (typeof b.sdp !== 'string' || !b.sdp.startsWith('v=0')) throw new HttpError(400, 'SDP no válido');
      await audio.acceptAnswer(b.sdp);
      return {};
    },
    dial: (b) => {
      const raw = typeof b.to === 'string' ? b.to.trim() : '';
      // Los separadores solo se limpian en números; una URI SIP con espacios se rechaza.
      const to = raw.startsWith('sip:') ? raw : raw.replace(/[\s.-]/g, '');
      if (!TARGET.test(to)) throw new HttpError(400, 'Destino no válido');
      if (audio.peerState !== 'connected') throw new HttpError(409, 'El audio del navegador no está conectado');
      if (b.record === true) phone.setRecording(true);
      return { call: callView(phone.dial(to)) };
    },
    answer: () => {
      if (audio.peerState !== 'connected') throw new HttpError(409, 'El audio del navegador no está conectado');
      phone.answer();
      return {};
    },
    reject: () => (phone.reject(), {}),
    hangup: () => (phone.hangup(), {}),
    record: (b) => {
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'Falta on');
      phone.setRecording(b.on);
      return {};
    },
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!allowedHosts.has(String(req.headers.host ?? ''))) throw new HttpError(421, 'Host no permitido');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', INDEX_HTML, true);
      if (req.method === 'GET' && url.pathname === '/app.js') return send(res, 200, 'text/javascript; charset=utf-8', APP_JS);
      if (req.method === 'GET' && url.pathname === '/app.css') return send(res, 200, 'text/css; charset=utf-8', APP_CSS);
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'No encontrado');
      if (!authorized(req)) throw new HttpError(401, 'Token no válido');

      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        res.write(JSON.stringify(snapshot()) + '\n');
        streams.add(res);
        const ping = setInterval(() => res.write('{"type":"ping"}\n'), 15000);
        req.on('close', () => {
          clearInterval(ping);
          streams.delete(res);
        });
        return;
      }
      const action = req.method === 'POST' ? actions[url.pathname.slice('/api/'.length)] : undefined;
      if (!action) throw new HttpError(404, 'No encontrado');
      const result = await action(await body(req));
      send(res, 200, 'application/json', JSON.stringify(result ?? {}));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 409;
      // Los errores del teléfono (p. ej. «No hay ninguna llamada») son mensajes para la persona.
      send(res, status, 'application/json', JSON.stringify({ error: (err as Error).message }));
    }
  });
  server.on('close', () => {
    clearTimeout(graceTimer);
    for (const res of streams) res.end();
  });
  return server;
}

function send(res: http.ServerResponse, status: number, type: string, payload: string, page = false): void {
  if (res.headersSent) return void res.end();
  if (page) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.setHeader('Permissions-Policy', 'microphone=(self)');
  }
  res.writeHead(status, { 'Content-Type': type });
  res.end(payload);
}
