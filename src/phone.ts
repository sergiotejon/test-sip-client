// Teléfono: une el agente SIP con el RTP y el audio del sistema.
// Es la pieza que reutilizará después el puente hacia client.

import { EventEmitter } from 'node:events';
import { AudioDevice } from './media/audio.ts';
import { decode, encode, type G711Codec } from './media/g711.ts';
import { RtpSession } from './media/rtp.ts';
import type { RemoteMedia } from './media/sdp.ts';
import { UserAgent, type CallInfo, type UaEvents } from './sip/ua.ts';
import type { AppConfig } from './config.ts';

export class Phone extends EventEmitter<UaEvents> {
  readonly ua: UserAgent;
  private readonly rtp: RtpSession;
  private readonly audio: AudioDevice;
  private codec: G711Codec = 'PCMA';
  private audioOn = false;

  constructor(cfg: AppConfig) {
    super();
    this.ua = new UserAgent(cfg);
    this.rtp = new RtpSession(cfg.rtpPort, cfg.localIp);
    this.audio = new AudioDevice(cfg.audioBackend);

    this.audio.on('frame', (pcm) => this.rtp.sendAudio(encode(this.codec, pcm)));
    this.audio.on('error', (err) => this.emit('error', err));
    this.rtp.on('audio', (payload) => this.audio.play(decode(this.codec, payload)));
    this.rtp.on('error', (err) => this.emit('error', err));

    this.ua.on('media', (call, media) => this.startMedia(media));
    this.ua.on('ended', () => this.stopMedia());
    this.ua.on('incoming', () => this.rtp.resetCounters());

    // Reemite todos los eventos del agente.
    const events: (keyof UaEvents)[] = [
      'registered', 'unregistered', 'register-failed', 'incoming', 'progress', 'answered', 'media', 'ended', 'trace', 'error',
    ];
    for (const name of events) {
      this.ua.on(name, (...args: unknown[]) => (this.emit as (n: string, ...a: unknown[]) => boolean)(name, ...args));
    }
  }

  async start(): Promise<void> {
    await this.rtp.bind();
    await this.ua.start();
  }

  async stop(): Promise<void> {
    this.stopMedia();
    await this.ua.stop();
    this.rtp.close();
  }

  dial(target: string): CallInfo {
    const call = this.ua.dial(target);
    this.rtp.resetCounters();
    return call;
  }

  answer(): void {
    this.ua.answer();
  }

  hangup(): void {
    this.ua.hangup();
  }

  reject(): void {
    this.ua.reject(486, 'Busy Here');
  }

  async dtmf(digits: string): Promise<void> {
    if (!this.ua.call || this.ua.call.state !== 'active') throw new Error('No hay ninguna llamada activa');
    for (const d of digits) {
      await this.rtp.sendDtmf(d);
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  get stats(): { sent: number; received: number; codec: G711Codec } {
    return { sent: this.rtp.sent, received: this.rtp.received, codec: this.codec };
  }

  private startMedia(media: RemoteMedia): void {
    this.codec = media.codec;
    this.rtp.setRemote(media.address, media.port, media.payloadType, media.dtmfPayloadType);
    if (!this.audioOn) {
      this.audio.start();
      this.audioOn = true;
    }
  }

  private stopMedia(): void {
    this.audio.stop();
    this.audioOn = false;
    this.rtp.reset();
  }
}
