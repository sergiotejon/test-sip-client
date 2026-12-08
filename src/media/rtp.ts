// Sesión RTP (RFC 3550) para G.711 a 8 kHz con paquetes de 20 ms, y DTMF RFC 4733.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';

export const SAMPLES_PER_PACKET = 160; // 20 ms a 8 kHz

const DTMF_EVENTS: Record<string, number> = {
  '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  '*': 10, '#': 11, A: 12, B: 13, C: 14, D: 15,
};

export interface RtpEvents {
  /** Carga útil, número de secuencia y marca de tiempo RTP (para medir jitter y pérdidas). */
  audio: [payload: Buffer, seq: number, timestamp: number];
  error: [err: Error];
}

export class RtpSession extends EventEmitter<RtpEvents> {
  private socket = dgram.createSocket('udp4');
  private remote: { address: string; port: number } | undefined;
  private payloadType = 8;
  private dtmfPayloadType: number | undefined;
  private seq = randomInt(0, 0xffff);
  private timestamp = randomInt(0, 0x7fffffff);
  private readonly ssrc = randomInt(0, 0x7fffffff);
  private first = true;
  private dtmfBusy = false;
  private readonly port: number;
  private readonly host: string | undefined;
  received = 0;
  sent = 0;

  constructor(port: number, host?: string) {
    super();
    this.port = port;
    this.host = host;
    this.socket.on('message', (buf, rinfo) => this.onPacket(buf, rinfo));
    this.socket.on('error', (err) => this.emit('error', err));
  }

  bind(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(this.port, this.host, () => {
        this.socket.off('error', reject);
        resolve();
      });
    });
  }

  setRemote(address: string, port: number, payloadType: number, dtmfPayloadType: number | undefined): void {
    this.remote = { address, port };
    this.payloadType = payloadType;
    this.dtmfPayloadType = dtmfPayloadType;
  }

  /** Deja de enviar y recibir hasta la próxima llamada. */
  reset(): void {
    this.remote = undefined;
    this.dtmfPayloadType = undefined;
    this.first = true;
  }

  resetCounters(): void {
    this.received = 0;
    this.sent = 0;
  }

  get hasDtmf(): boolean {
    return this.dtmfPayloadType !== undefined;
  }

  /** Envía 20 ms de audio ya codificado (160 bytes G.711). */
  sendAudio(payload: Buffer): void {
    if (!this.remote) return;
    if (!this.dtmfBusy) this.send(this.payloadType, this.first, this.timestamp, payload);
    this.first = false;
    this.timestamp = (this.timestamp + SAMPLES_PER_PACKET) >>> 0;
  }

  /** Envía un dígito DTMF como telephone-event (RFC 4733), unos 100 ms. */
  async sendDtmf(digit: string): Promise<void> {
    const event = DTMF_EVENTS[digit.toUpperCase()];
    if (event === undefined) throw new Error(`Dígito DTMF no válido: ${digit}`);
    if (this.dtmfPayloadType === undefined || !this.remote) throw new Error('El otro extremo no acepta DTMF RFC 4733');
    const pt = this.dtmfPayloadType;
    const ts = this.timestamp;
    const volume = 10;
    this.dtmfBusy = true;
    try {
      const steps = 5;
      for (let i = 1; i <= steps; i++) {
        const end = i === steps;
        const duration = i * SAMPLES_PER_PACKET;
        const payload = Buffer.from([event, (end ? 0x80 : 0) | volume, duration >> 8, duration & 0xff]);
        const repeats = end ? 3 : 1; // el paquete final se repite por si se pierde
        for (let r = 0; r < repeats; r++) this.send(pt, i === 1, ts, payload);
        await new Promise((res) => setTimeout(res, 20));
      }
    } finally {
      this.dtmfBusy = false;
    }
  }

  private send(pt: number, marker: boolean, timestamp: number, payload: Buffer): void {
    if (!this.remote) return;
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = (marker ? 0x80 : 0) | (pt & 0x7f);
    header.writeUInt16BE(this.seq, 2);
    header.writeUInt32BE(timestamp >>> 0, 4);
    header.writeUInt32BE(this.ssrc, 8);
    this.seq = (this.seq + 1) & 0xffff;
    try {
      this.socket.send(Buffer.concat([header, payload]), this.remote.port, this.remote.address);
      this.sent++;
    } catch (err) {
      this.emit('error', err as Error);
    }
  }

  private onPacket(buf: Buffer, rinfo: dgram.RemoteInfo): void {
    if (buf.length < 12 || buf[0]! >> 6 !== 2) return;
    const csrcCount = buf[0]! & 0x0f;
    const hasExtension = (buf[0]! & 0x10) !== 0;
    const hasPadding = (buf[0]! & 0x20) !== 0;
    const pt = buf[1]! & 0x7f;
    let offset = 12 + csrcCount * 4;
    if (hasExtension) {
      if (buf.length < offset + 4) return;
      offset += 4 + buf.readUInt16BE(offset + 2) * 4;
    }
    let end = buf.length;
    if (hasPadding) end -= buf[buf.length - 1]!;
    if (offset >= end) return;
    // Solo aceptamos audio de la dirección que anunció el SDP: así nadie más puede colarse en la llamada.
    if (!this.remote || this.remote.address !== rinfo.address || this.remote.port !== rinfo.port) return;
    if (pt !== this.payloadType) return; // ignoramos telephone-event y comfort noise entrantes
    this.received++;
    this.emit('audio', buf.subarray(offset, end), buf.readUInt16BE(2), buf.readUInt32BE(4));
  }

  close(): void {
    this.socket.close();
  }
}
