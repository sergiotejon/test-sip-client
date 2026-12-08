// Agente de usuario SIP mínimo sobre UDP: registro, una llamada a la vez (saliente o entrante),
// CANCEL, BYE, re-INVITE/UPDATE, OPTIONS, Digest y NAT básico (received/rport + keep-alive).
// Todo el tráfico va al proxy de salida. No conoce el audio: solo negocia SDP y avisa con `media`.

import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import {
  buildResponse,
  cseqOf,
  getHeader,
  getHeaders,
  headerParam,
  newBranch,
  parse,
  randomToken,
  serialize,
  uriOf,
  type Header,
  type SipRequest,
  type SipResponse,
} from './message.ts';
import { digestAuthorization } from './digest.ts';
import { buildSdp, parseSdp, type RemoteMedia } from '../media/sdp.ts';


/** Motivo de fin de llamada cuando cuelga la otra persona. */
export const REMOTE_HANGUP = 'colgó el otro extremo';
export interface UaConfig {
  /** Usuario de la AOR: sip:<user>@<domain>. */
  user: string;
  /** Usuario para Digest (por defecto, el mismo que user). */
  authUser: string;
  domain: string;
  proxyHost: string;
  proxyPort: number;
  localIp: string;
  sipPort: number;
  rtpPort: number;
  password?: string;
  registerExpires: number;
  /** auto: usa la IP/puerto que el servidor ve (received/rport) en Contact y SDP. */
  nat: 'off' | 'auto';
  /** Cada cuántos segundos mandar CRLFCRLF al proxy para mantener abierto el NAT (0 = nunca). */
  keepaliveSeconds: number;
  userAgent: string;
}

export type CallState = 'calling' | 'early' | 'incoming' | 'active' | 'ended';

export interface CallInfo {
  callId: string;
  direction: 'in' | 'out';
  peer: string;
  state: CallState;
  startedAt: Date;
  answeredAt?: Date;
}

export interface UaEvents {
  registered: [expires: number];
  unregistered: [];
  'register-failed': [reason: string];
  incoming: [call: CallInfo];
  progress: [call: CallInfo, status: number, reason: string];
  answered: [call: CallInfo];
  media: [call: CallInfo, remote: RemoteMedia];
  ended: [call: CallInfo, reason: string];
  trace: [direction: 'in' | 'out', text: string];
  error: [err: Error];
}

interface Call extends CallInfo {
  localTag: string;
  remoteTag?: string;
  localNameAddr: string;
  remoteNameAddr: string;
  remoteTarget: string;
  routeSet: string[];
  localSeq: number;
  invite: SipRequest;
  inviteRinfo?: dgram.RemoteInfo;
  gotProvisional: boolean;
  cancelRequested: boolean;
  authTried: boolean;
  remoteMedia?: RemoteMedia;
  sdpSession: string;
  sdpVersion: number;
  lastSdpCore?: string;
  ack?: SipRequest;
  okTimer?: NodeJS.Timeout;
  okDeadline?: NodeJS.Timeout;
  ringTimer?: NodeJS.Timeout;
}

interface ClientTx {
  req: SipRequest;
  invite: boolean;
  timer?: NodeJS.Timeout;
  timeout?: NodeJS.Timeout;
  final: boolean;
  onResponse: (res: SipResponse, retransmission: boolean) => void;
  onTimeout: () => void;
}

const T1 = 500;
const T2 = 4000;
const TIMER_B = 64 * T1;
const RING_TIMEOUT = 60_000;
const SERVER_CACHE_MAX = 256;
const ALLOW = 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO, NOTIFY';

export class UserAgent extends EventEmitter<UaEvents> {
  private readonly cfg: UaConfig;
  private readonly socket = dgram.createSocket('udp4');
  private readonly txs = new Map<string, ClientTx>();
  private readonly serverCache = new Map<string, { response?: Buffer; timer: NodeJS.Timeout }>();
  private reg = {
    callId: randomToken(12),
    fromTag: randomToken(6),
    cseq: randomInt(1, 10000),
    timer: undefined as NodeJS.Timeout | undefined,
    serviceRoute: [] as string[],
    registered: false,
    stopping: false,
  };
  private current: Call | undefined;
  private publicAddr: { host: string; port: number } | undefined;
  private keepaliveTimer: NodeJS.Timeout | undefined;
  /** IPs del proxy: solo se aceptan peticiones que vengan de ellas. */
  private proxyAddresses = new Set<string>();

  constructor(cfg: UaConfig) {
    super();
    this.cfg = cfg;
    this.socket.on('message', (buf, rinfo) => this.onDatagram(buf, rinfo));
    this.socket.on('error', (err) => this.emit('error', err));
  }

  get aor(): string {
    return `sip:${this.cfg.user}@${this.cfg.domain}`;
  }

  get registered(): boolean {
    return this.reg.registered;
  }

  get call(): CallInfo | undefined {
    return this.current;
  }

  private get contactHostPort(): string {
    return `${this.publicAddr?.host ?? this.cfg.localIp}:${this.publicAddr?.port ?? this.cfg.sipPort}`;
  }

  private get contact(): string {
    return `<sip:${this.cfg.user}@${this.contactHostPort};transport=udp>`;
  }

  /** IP que anunciamos en el SDP. Con NAT se supone que el router conserva el puerto RTP. */
  private get mediaAddress(): string {
    return this.publicAddr?.host ?? this.cfg.localIp;
  }

  async start(): Promise<void> {
    const resolved = await lookup(this.cfg.proxyHost, { all: true, family: 4 });
    this.proxyAddresses = new Set(resolved.map((r) => r.address));
    await new Promise<void>((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(this.cfg.sipPort, this.cfg.localIp, () => {
        this.socket.off('error', reject);
        resolve();
      });
    });
    this.register(this.cfg.registerExpires);
    if (this.cfg.keepaliveSeconds > 0) {
      this.keepaliveTimer = setInterval(
        () => this.socket.send('\r\n\r\n', this.cfg.proxyPort, this.cfg.proxyHost),
        this.cfg.keepaliveSeconds * 1000,
      );
    }
  }

  /** Cuelga, se da de baja (solo nuestro Contact, nunca `*`: el HGU sigue registrado) y cierra. */
  async stop(): Promise<void> {
    this.reg.stopping = true;
    clearTimeout(this.reg.timer);
    clearInterval(this.keepaliveTimer);
    if (this.current) this.hangup();
    if (this.reg.registered) {
      await new Promise<void>((resolve) => {
        const done = setTimeout(resolve, 2000);
        this.once('unregistered', () => {
          clearTimeout(done);
          resolve();
        });
        this.register(0);
      });
    }
    for (const tx of this.txs.values()) {
      clearTimeout(tx.timer);
      clearTimeout(tx.timeout);
    }
    for (const entry of this.serverCache.values()) clearTimeout(entry.timer);
    this.socket.close();
  }

  // ---------------------------------------------------------------- transporte

  private sendRaw(msg: SipRequest | SipResponse, to?: { address: string; port: number }): void {
    const buf = serialize(msg);
    this.emit('trace', 'out', buf.toString('utf8'));
    this.socket.send(buf, to?.port ?? this.cfg.proxyPort, to?.address ?? this.cfg.proxyHost);
  }

  private onDatagram(buf: Buffer, rinfo: dgram.RemoteInfo): void {
    const text = buf.toString('utf8');
    if (!text.trim()) return; // keep-alive CRLF
    this.emit('trace', 'in', text);
    const msg = parse(buf);
    if (!msg) return;
    try {
      if (msg.kind === 'response') this.onResponse(msg);
      else this.onRequest(msg, rinfo);
    } catch (err) {
      this.emit('error', err as Error);
    }
  }

  private baseHeaders(branch: string): Header[] {
    return [
      { name: 'via', value: `SIP/2.0/UDP ${this.cfg.localIp}:${this.cfg.sipPort};branch=${branch};rport` },
      { name: 'max-forwards', value: '70' },
    ];
  }

  private topBranch(msg: SipRequest | SipResponse): string {
    return headerParam(getHeaders(msg, 'via')[0] ?? '', 'branch') ?? '';
  }

  /** Transacción cliente con retransmisiones UDP (RFC 3261 §17.1). */
  private startTx(
    req: SipRequest,
    onResponse: ClientTx['onResponse'],
    onTimeout: ClientTx['onTimeout'] = () => {},
  ): void {
    const key = `${this.topBranch(req)}:${req.method}`;
    const tx: ClientTx = { req, invite: req.method === 'INVITE', final: false, onResponse, onTimeout };
    this.txs.set(key, tx);
    let interval = T1;
    const retransmit = () => {
      tx.timer = setTimeout(() => {
        this.sendRaw(req);
        interval = tx.invite ? interval * 2 : Math.min(interval * 2, T2);
        retransmit();
      }, interval);
    };
    this.sendRaw(req);
    retransmit();
    tx.timeout = setTimeout(() => {
      clearTimeout(tx.timer);
      if (!tx.final) {
        this.txs.delete(key);
        tx.onTimeout();
      }
    }, TIMER_B);
  }

  private onResponse(res: SipResponse): void {
    const key = `${this.topBranch(res)}:${cseqOf(res).method}`;
    const tx = this.txs.get(key);
    if (!tx) return;
    const retransmission = tx.final;
    if (res.status >= 200) {
      if (!tx.final) {
        tx.final = true;
        clearTimeout(tx.timer);
        clearTimeout(tx.timeout);
        // Se guarda un rato para reconocer las respuestas finales retransmitidas.
        setTimeout(() => this.txs.delete(key), TIMER_B).unref();
      }
    } else if (tx.invite) {
      // Un provisional detiene las retransmisiones del INVITE y el Timer B: ya solo esperamos la final.
      clearTimeout(tx.timer);
      clearTimeout(tx.timeout);
    }
    tx.onResponse(res, retransmission);
  }

  /** Responde y guarda la respuesta para reenviarla si la petición llega retransmitida. */
  private reply(req: SipRequest, rinfo: dgram.RemoteInfo, res: SipResponse): void {
    const key = `${this.topBranch(req)}:${req.method}`;
    const buf = serialize(res);
    const old = this.serverCache.get(key);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.serverCache.delete(key), TIMER_B);
    timer.unref();
    if (!old && this.serverCache.size >= SERVER_CACHE_MAX) {
      const oldest = this.serverCache.keys().next().value!;
      clearTimeout(this.serverCache.get(oldest)!.timer);
      this.serverCache.delete(oldest);
    }
    this.serverCache.set(key, { response: buf, timer });
    this.emit('trace', 'out', buf.toString('utf8'));
    this.socket.send(buf, rinfo.port, rinfo.address);
  }

  // ---------------------------------------------------------------- registro

  private register(expires: number, authorization?: { name: string; value: string }): void {
    clearTimeout(this.reg.timer);
    const cseq = ++this.reg.cseq;
    const headers: Header[] = [
      ...this.baseHeaders(newBranch()),
      { name: 'from', value: `<${this.aor}>;tag=${this.reg.fromTag}` },
      { name: 'to', value: `<${this.aor}>` },
      { name: 'call-id', value: this.reg.callId },
      { name: 'cseq', value: `${cseq} REGISTER` },
      { name: 'contact', value: this.contact },
      { name: 'expires', value: String(expires) },
      { name: 'allow', value: ALLOW },
      { name: 'user-agent', value: this.cfg.userAgent },
    ];
    if (authorization) headers.push(authorization);
    const req: SipRequest = { kind: 'request', method: 'REGISTER', uri: `sip:${this.cfg.domain}`, headers, body: '' };

    this.startTx(
      req,
      (res, retransmission) => {
        if (retransmission || res.status < 200) return;
        if (res.status === 200) {
          if (expires === 0) {
            this.reg.registered = false;
            this.emit('unregistered');
            return;
          }
          if (this.learnPublicAddress(res)) {
            this.register(this.cfg.registerExpires); // vuelve a registrarse con el Contact público
            return;
          }
          const granted = this.grantedExpires(res, expires);
          this.reg.serviceRoute = getHeaders(res, 'service-route');
          this.reg.registered = true;
          this.emit('registered', granted);
          const refresh = Math.max(5, Math.min(granted * 0.8, granted - 10));
          this.reg.timer = setTimeout(() => this.register(this.cfg.registerExpires), refresh * 1000);
          return;
        }
        if ((res.status === 401 || res.status === 407) && this.cfg.password && !authorization) {
          const challenge = getHeader(res, res.status === 401 ? 'www-authenticate' : 'proxy-authenticate') ?? '';
          const value = digestAuthorization({
            challenge,
            method: 'REGISTER',
            uri: req.uri,
            username: this.cfg.authUser,
            password: this.cfg.password,
          });
          this.register(expires, { name: res.status === 401 ? 'authorization' : 'proxy-authorization', value });
          return;
        }
        this.registerFailed(`${res.status} ${res.reason}`);
      },
      () => this.registerFailed('sin respuesta del proxy'),
    );
  }

  /** Con SIP_NAT=auto, toma la dirección que el servidor vio (Via received/rport). Devuelve true si cambió. */
  private learnPublicAddress(res: SipResponse): boolean {
    if (this.cfg.nat !== 'auto') return false;
    const via = getHeaders(res, 'via')[0] ?? '';
    const host = headerParam(via, 'received');
    const port = Number(headerParam(via, 'rport') ?? this.cfg.sipPort);
    if (!host || !Number.isInteger(port)) return false;
    const current = this.publicAddr ?? { host: this.cfg.localIp, port: this.cfg.sipPort };
    if (current.host === host && current.port === port) return false;
    this.publicAddr = { host, port };
    return true;
  }

  /** Repite una petición rechazada con 401/407 añadiendo la credencial Digest. */
  private withAuth(req: SipRequest, res: SipResponse, seq: number): SipRequest | undefined {
    if (!this.cfg.password) return undefined;
    const proxy = res.status === 407;
    const challenge = getHeader(res, proxy ? 'proxy-authenticate' : 'www-authenticate');
    if (!challenge) return undefined;
    const value = digestAuthorization({
      challenge,
      method: req.method,
      uri: req.uri,
      username: this.cfg.authUser,
      password: this.cfg.password,
    });
    const headers: Header[] = req.headers
      .filter((h) => h.name !== 'authorization' && h.name !== 'proxy-authorization')
      .map((h) => {
        if (h.name === 'via') return { name: 'via', value: h.value.replace(/branch=[^;]+/, `branch=${newBranch()}`) };
        if (h.name === 'cseq') return { name: 'cseq', value: `${seq} ${req.method}` };
        return h;
      });
    headers.push({ name: proxy ? 'proxy-authorization' : 'authorization', value });
    return { ...req, headers };
  }

  private grantedExpires(res: SipResponse, requested: number): number {
    const mine = `@${this.contactHostPort}`;
    for (const c of getHeaders(res, 'contact')) {
      if (!uriOf(c).includes(mine)) continue;
      const e = headerParam(c, 'expires');
      if (e) return Number(e);
    }
    const header = getHeader(res, 'expires');
    return header ? Number(header) : requested;
  }

  private registerFailed(reason: string): void {
    this.reg.registered = false;
    if (this.reg.stopping) {
      this.emit('unregistered');
      return;
    }
    this.emit('register-failed', reason);
    this.reg.timer = setTimeout(() => this.register(this.cfg.registerExpires), 30_000);
  }

  // ---------------------------------------------------------------- llamadas salientes

  /** Llama a un número (`600123456`) o a una URI SIP completa. */
  dial(target: string): CallInfo {
    if (this.current) throw new Error('Ya hay una llamada en curso');
    if (!this.reg.registered) throw new Error('No estamos registrados');
    const clean = target.replace(/[\s.-]/g, '');
    const uri = clean.startsWith('sip:') ? clean : `sip:${clean}@${this.cfg.domain}`;
    if (!/^sip:[^@\s]+@[^\s]+$/.test(uri)) throw new Error(`Destino no válido: ${target}`);

    const localTag = randomToken(6);
    const callId = randomToken(12);
    const call: Call = {
      callId,
      direction: 'out',
      peer: uri,
      state: 'calling',
      startedAt: new Date(),
      localTag,
      localNameAddr: `<${this.aor}>`,
      remoteNameAddr: `<${uri}>`,
      remoteTarget: uri,
      routeSet: [],
      localSeq: 1,
      invite: undefined as unknown as SipRequest,
      gotProvisional: false,
      cancelRequested: false,
      authTried: false,
      sdpSession: String(randomInt(1, 2 ** 31)),
      sdpVersion: 1,
    };
    const body = buildSdp({ address: this.mediaAddress, port: this.cfg.rtpPort, sessionId: call.sdpSession, version: 1 });
    const invite: SipRequest = {
      kind: 'request',
      method: 'INVITE',
      uri,
      headers: [
        ...this.baseHeaders(newBranch()),
        ...this.reg.serviceRoute.map((r) => ({ name: 'route', value: r })),
        { name: 'from', value: `${call.localNameAddr};tag=${localTag}` },
        { name: 'to', value: call.remoteNameAddr },
        { name: 'call-id', value: callId },
        { name: 'cseq', value: '1 INVITE' },
        { name: 'contact', value: this.contact },
        { name: 'allow', value: ALLOW },
        { name: 'user-agent', value: this.cfg.userAgent },
        { name: 'content-type', value: 'application/sdp' },
      ],
      body,
    };
    call.invite = invite;
    this.current = call;
    this.startTx(
      invite,
      (res, retransmission) => this.onInviteResponse(call, res, retransmission),
      () => this.endCall(call, 'sin respuesta (timeout)'),
    );
    return call;
  }

  private onInviteResponse(call: Call, res: SipResponse, retransmission: boolean): void {
    if (res.status < 200) {
      const first = !call.gotProvisional;
      call.gotProvisional = true;
      if (call.cancelRequested) {
        if (first) this.sendCancel(call); // colgamos antes de cualquier provisional
        return;
      }
      if (res.status === 100 || call.state === 'ended') return;
      call.state = 'early';
      this.emit('progress', call, res.status, res.reason);
      if (res.body) this.applyRemoteSdp(call, res.body);
      return;
    }

    if (res.status < 300) {
      if (retransmission && call.ack) {
        this.sendRaw(call.ack); // el 200 OK se retransmite hasta que llega nuestro ACK
        return;
      }
      const to = getHeader(res, 'to') ?? '';
      call.remoteTag = headerParam(to, 'tag');
      call.remoteTarget = uriOf(getHeaders(res, 'contact')[0] ?? call.remoteTarget);
      call.routeSet = getHeaders(res, 'record-route').reverse();
      call.ack = this.buildInDialog(call, 'ACK', { seq: cseqOf(call.invite).seq });
      this.sendRaw(call.ack);
      if (call.state === 'ended' || call.cancelRequested) {
        // Contestaron justo cuando cancelábamos: cerramos con BYE.
        this.sendBye(call);
        this.endCall(call, 'cancelada');
        return;
      }
      if (res.body) this.applyRemoteSdp(call, res.body);
      call.state = 'active';
      call.answeredAt = new Date();
      this.emit('answered', call);
      return;
    }

    // Respuesta final de error: ACK salto a salto, con la misma Via que el INVITE.
    const ack: SipRequest = {
      kind: 'request',
      method: 'ACK',
      uri: call.invite.uri,
      headers: [
        ...call.invite.headers.filter((h) => ['via', 'max-forwards', 'route', 'from', 'call-id'].includes(h.name)),
        { name: 'to', value: getHeader(res, 'to') ?? '' },
        { name: 'cseq', value: `${cseqOf(call.invite).seq} ACK` },
      ],
      body: '',
    };
    this.sendRaw(ack);
    if (retransmission) return;
    if ((res.status === 401 || res.status === 407) && !call.authTried && !call.cancelRequested) {
      call.authTried = true;
      call.localSeq = cseqOf(call.invite).seq + 1;
      const retry = this.withAuth(call.invite, res, call.localSeq);
      if (retry) {
        call.invite = retry;
        call.gotProvisional = false;
        this.startTx(
          retry,
          (r, again) => this.onInviteResponse(call, r, again),
          () => this.endCall(call, 'sin respuesta (timeout)'),
        );
        return;
      }
    }
    this.endCall(call, call.cancelRequested ? 'cancelada' : `${res.status} ${res.reason}`);
  }

  private sendCancel(call: Call): void {
    const cancel: SipRequest = {
      kind: 'request',
      method: 'CANCEL',
      uri: call.invite.uri,
      headers: [
        ...call.invite.headers.filter((h) => ['via', 'max-forwards', 'route', 'from', 'to', 'call-id'].includes(h.name)),
        { name: 'cseq', value: `${cseqOf(call.invite).seq} CANCEL` },
        { name: 'user-agent', value: this.cfg.userAgent },
      ],
      body: '',
    };
    this.startTx(cancel, () => {});
  }

  // ---------------------------------------------------------------- peticiones dentro del diálogo

  private buildInDialog(call: Call, method: string, opts: { seq?: number; body?: string } = {}): SipRequest {
    const seq = opts.seq ?? ++call.localSeq;
    const headers: Header[] = [
      ...this.baseHeaders(newBranch()),
      ...call.routeSet.map((r) => ({ name: 'route', value: r })),
      { name: 'from', value: `${call.localNameAddr};tag=${call.localTag}` },
      { name: 'to', value: call.remoteTag ? `${call.remoteNameAddr};tag=${call.remoteTag}` : call.remoteNameAddr },
      { name: 'call-id', value: call.callId },
      { name: 'cseq', value: `${seq} ${method}` },
      { name: 'user-agent', value: this.cfg.userAgent },
    ];
    if (method !== 'ACK') headers.push({ name: 'contact', value: this.contact });
    if (opts.body) headers.push({ name: 'content-type', value: 'application/sdp' });
    return { kind: 'request', method, uri: call.remoteTarget, headers, body: opts.body ?? '' };
  }

  private sendBye(call: Call): void {
    const bye = this.buildInDialog(call, 'BYE');
    let retried = false;
    this.startTx(bye, (res, retransmission) => {
      if (retransmission || retried || (res.status !== 401 && res.status !== 407)) return;
      retried = true;
      const retry = this.withAuth(bye, res, ++call.localSeq);
      if (retry) this.startTx(retry, () => {});
    });
  }

  /** Cuelga, cancela o rechaza según el estado de la llamada. */
  hangup(): void {
    const call = this.current;
    if (!call) throw new Error('No hay ninguna llamada');
    if (call.direction === 'out' && (call.state === 'calling' || call.state === 'early')) {
      call.cancelRequested = true;
      if (call.gotProvisional) this.sendCancel(call);
      // Si aún no hubo provisional, el CANCEL sale en cuanto llegue (RFC 3261 §9.1).
      this.endCall(call, 'cancelada');
      return;
    }
    if (call.direction === 'in' && call.state === 'incoming') {
      this.reject(603, 'Decline');
      return;
    }
    if (call.state === 'active') {
      this.sendBye(call);
      this.endCall(call, 'colgaste');
    }
  }

  // ---------------------------------------------------------------- llamadas entrantes

  answer(): void {
    const call = this.current;
    if (!call || call.direction !== 'in' || call.state !== 'incoming' || !call.inviteRinfo) {
      throw new Error('No hay ninguna llamada entrante');
    }
    const ok = buildResponse(call.invite, 200, 'OK', {
      toTag: call.localTag,
      headers: [
        { name: 'contact', value: this.contact },
        { name: 'allow', value: ALLOW },
        { name: 'user-agent', value: this.cfg.userAgent },
        { name: 'content-type', value: 'application/sdp' },
      ],
      body: this.localSdp(call),
    });
    this.reply(call.invite, call.inviteRinfo, ok);
    this.retransmitOk(call, call.invite, call.inviteRinfo, ok);
    call.state = 'active';
    call.answeredAt = new Date();
    this.emit('answered', call);
    if (call.remoteMedia) this.emit('media', call, call.remoteMedia);
  }

  reject(status = 486, reason = 'Busy Here'): void {
    const call = this.current;
    if (!call || call.direction !== 'in' || call.state !== 'incoming' || !call.inviteRinfo) {
      throw new Error('No hay ninguna llamada entrante');
    }
    this.reply(call.invite, call.inviteRinfo, buildResponse(call.invite, status, reason, { toTag: call.localTag }));
    this.endCall(call, 'rechazada');
  }

  /** El 2xx a un INVITE se retransmite hasta que llega el ACK (RFC 3261 §13.3.1.4). */
  private retransmitOk(call: Call, req: SipRequest, rinfo: dgram.RemoteInfo, ok: SipResponse): void {
    clearTimeout(call.okTimer);
    clearTimeout(call.okDeadline);
    let interval = T1;
    const again = () => {
      call.okTimer = setTimeout(() => {
        this.reply(req, rinfo, ok);
        interval = Math.min(interval * 2, T2);
        again();
      }, interval);
    };
    again();
    call.okDeadline = setTimeout(() => {
      clearTimeout(call.okTimer);
      if (this.current === call && call.state === 'active' && req === call.invite) {
        this.sendBye(call);
        this.endCall(call, 'no llegó el ACK');
      }
    }, TIMER_B);
  }

  private onRequest(req: SipRequest, rinfo: dgram.RemoteInfo): void {
    // Solo hablamos con nuestro proxy: lo demás se descarta sin responder (evita llamadas falsas y reflexión).
    if (!this.proxyAddresses.has(rinfo.address)) return;
    if (req.method !== 'ACK') {
      const cached = this.serverCache.get(`${this.topBranch(req)}:${req.method}`);
      if (cached) {
        if (cached.response) this.socket.send(cached.response, rinfo.port, rinfo.address);
        return;
      }
    }

    const callId = getHeader(req, 'call-id');
    const toTag = headerParam(getHeader(req, 'to') ?? '', 'tag');
    const fromTag = headerParam(getHeader(req, 'from') ?? '', 'tag');
    let call = this.current && this.current.callId === callId ? this.current : undefined;
    // Dentro del diálogo, las etiquetas tienen que coincidir (el CANCEL aún no lleva la nuestra).
    if (call && req.method !== 'CANCEL' && toTag !== undefined) {
      if (toTag !== call.localTag || (call.remoteTag !== undefined && fromTag !== call.remoteTag)) call = undefined;
    }

    switch (req.method) {
      case 'INVITE':
        if (toTag) return this.onReInvite(req, rinfo, call);
        return this.onIncomingInvite(req, rinfo);
      case 'ACK':
        if (call) {
          clearTimeout(call.okTimer);
          clearTimeout(call.okDeadline);
          if (req.body) this.applyRemoteSdp(call, req.body);
        }
        return;
      case 'CANCEL':
        return this.onCancel(req, rinfo, call);
      case 'BYE':
        if (!call) return this.reply(req, rinfo, buildResponse(req, 481, 'Call/Transaction Does Not Exist'));
        this.reply(req, rinfo, buildResponse(req, 200, 'OK'));
        this.endCall(call, REMOTE_HANGUP);
        return;
      case 'UPDATE': {
        if (!call) return this.reply(req, rinfo, buildResponse(req, 481, 'Call/Transaction Does Not Exist'));
        if (!req.body) return this.reply(req, rinfo, buildResponse(req, 200, 'OK', { headers: [{ name: 'contact', value: this.contact }] }));
        if (!this.applyRemoteSdp(call, req.body)) return this.reply(req, rinfo, buildResponse(req, 488, 'Not Acceptable Here'));
        this.reply(req, rinfo, this.sdpResponse(req, call));
        return;
      }
      case 'OPTIONS':
        return this.reply(
          req,
          rinfo,
          buildResponse(req, 200, 'OK', {
            toTag: toTag ? undefined : randomToken(6),
            headers: [
              { name: 'allow', value: ALLOW },
              { name: 'accept', value: 'application/sdp' },
            ],
          }),
        );
      case 'INFO':
      case 'NOTIFY':
        return this.reply(req, rinfo, buildResponse(req, 200, 'OK'));
      default:
        return this.reply(req, rinfo, buildResponse(req, 501, 'Not Implemented', { headers: [{ name: 'allow', value: ALLOW }] }));
    }
  }

  private onIncomingInvite(req: SipRequest, rinfo: dgram.RemoteInfo): void {
    if (this.current) {
      this.reply(req, rinfo, buildResponse(req, 486, 'Busy Here', { toTag: randomToken(6) }));
      return;
    }
    const from = getHeader(req, 'from') ?? '';
    const call: Call = {
      callId: getHeader(req, 'call-id') ?? '',
      direction: 'in',
      peer: uriOf(from),
      state: 'incoming',
      startedAt: new Date(),
      localTag: randomToken(6),
      remoteTag: headerParam(from, 'tag'),
      localNameAddr: (getHeader(req, 'to') ?? `<${this.aor}>`).replace(/;\s*tag=[^;]*/i, ''),
      remoteNameAddr: from.replace(/;\s*tag=[^;]*/i, ''),
      remoteTarget: uriOf(getHeaders(req, 'contact')[0] ?? from),
      routeSet: getHeaders(req, 'record-route'),
      localSeq: randomInt(1, 10000),
      invite: req,
      inviteRinfo: rinfo,
      gotProvisional: true,
      cancelRequested: false,
      authTried: false,
      sdpSession: String(randomInt(1, 2 ** 31)),
      sdpVersion: 1,
    };
    if (req.body && !this.applyRemoteSdp(call, req.body, false)) {
      this.reply(req, rinfo, buildResponse(req, 488, 'Not Acceptable Here', { toTag: call.localTag }));
      return;
    }
    this.current = call;
    this.reply(req, rinfo, buildResponse(req, 100, 'Trying'));
    this.reply(
      req,
      rinfo,
      buildResponse(req, 180, 'Ringing', { toTag: call.localTag, headers: [{ name: 'contact', value: this.contact }] }),
    );
    call.ringTimer = setTimeout(() => {
      if (this.current === call && call.state === 'incoming') {
        this.reply(req, rinfo, buildResponse(req, 480, 'Temporarily Unavailable', { toTag: call.localTag }));
        this.endCall(call, 'nadie contestó');
      }
    }, RING_TIMEOUT);
    this.emit('incoming', call);
  }

  private onReInvite(req: SipRequest, rinfo: dgram.RemoteInfo, call: Call | undefined): void {
    if (!call) {
      this.reply(req, rinfo, buildResponse(req, 481, 'Call/Transaction Does Not Exist'));
      return;
    }
    if (req.body && !this.applyRemoteSdp(call, req.body)) {
      this.reply(req, rinfo, buildResponse(req, 488, 'Not Acceptable Here'));
      return;
    }
    const ok = this.sdpResponse(req, call);
    this.reply(req, rinfo, ok);
    this.retransmitOk(call, req, rinfo, ok);
  }

  private onCancel(req: SipRequest, rinfo: dgram.RemoteInfo, call: Call | undefined): void {
    if (!call || call.direction !== 'in') {
      this.reply(req, rinfo, buildResponse(req, 481, 'Call/Transaction Does Not Exist'));
      return;
    }
    this.reply(req, rinfo, buildResponse(req, 200, 'OK'));
    if (call.state === 'incoming' && call.inviteRinfo) {
      this.reply(call.invite, call.inviteRinfo, buildResponse(call.invite, 487, 'Request Terminated', { toTag: call.localTag }));
      this.endCall(call, 'el llamante colgó antes de contestar');
    }
  }

  // ---------------------------------------------------------------- SDP y fin de llamada

  private sdpResponse(req: SipRequest, call: Call): SipResponse {
    return buildResponse(req, 200, 'OK', {
      headers: [
        { name: 'contact', value: this.contact },
        { name: 'allow', value: ALLOW },
        { name: 'content-type', value: 'application/sdp' },
      ],
      body: this.localSdp(call),
    });
  }

  /** Nuestro SDP. La versión del o= solo sube si el contenido cambia (RFC 3264 §8). */
  private localSdp(call: Call): string {
    const build = (version: number) =>
      buildSdp({
        address: this.mediaAddress,
        port: this.cfg.rtpPort,
        sessionId: call.sdpSession,
        version,
        answerTo: call.remoteMedia,
      });
    const core = build(0).replace(/^o=.*$/m, '');
    if (call.lastSdpCore !== undefined && call.lastSdpCore !== core) call.sdpVersion++;
    call.lastSdpCore = core;
    return build(call.sdpVersion);
  }

  private applyRemoteSdp(call: Call, body: string, emit = true): boolean {
    const media = parseSdp(body);
    if (!media) return false;
    const prev = call.remoteMedia;
    call.remoteMedia = media;
    const changed =
      !prev || prev.address !== media.address || prev.port !== media.port || prev.payloadType !== media.payloadType;
    if (emit && changed && call.state !== 'incoming') this.emit('media', call, media);
    return true;
  }

  private endCall(call: Call, reason: string): void {
    if (call.state === 'ended') return;
    // La transacción INVITE sigue viva: si llega un provisional tras colgar, envía el CANCEL.
    call.state = 'ended';
    clearTimeout(call.okTimer);
    clearTimeout(call.okDeadline);
    clearTimeout(call.ringTimer);
    if (this.current === call) this.current = undefined;
    this.emit('ended', call, reason);
  }
}

