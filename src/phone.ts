// Teléfono: une el agente SIP con el RTP y el audio del sistema.
// Es la pieza que reutilizará después el puente hacia client.

import { EventEmitter } from 'node:events';
import { AudioDevice } from './media/audio.ts';
import { AEC_SINK, AEC_SOURCE, EchoCanceller, listDevices, resolveDevice } from './media/aec.ts';
import { MediaClock, type MediaStats } from './media/clock.ts';
import { Downsampler16to8 } from './media/resample.ts';
import { decode, encode, type G711Codec } from './media/g711.ts';
import { RtpSession } from './media/rtp.ts';
import { pairBluetooth, useHandsFree } from './media/bluetooth.ts';
import { hangupTone } from './media/tones.ts';
import { CallRecorder, type RecordingInfo } from './record/recorder.ts';
import type { RemoteMedia } from './media/sdp.ts';
import { REMOTE_HANGUP, UserAgent, type CallInfo, type UaEvents } from './sip/ua.ts';
import type { AppConfig } from './config.ts';

export interface PhoneEvents extends UaEvents {
  recording: [on: boolean];
  recorded: [info: RecordingInfo];
}

export class Phone extends EventEmitter<PhoneEvents> {
  readonly ua: UserAgent;
  private readonly rtp: RtpSession;
  private readonly audio: AudioDevice;
  private readonly clock: MediaClock;
  private readonly downsampler = new Downsampler16to8();
  private codec: G711Codec = 'PCMA';
  private audioOn = false;
  private recorder: CallRecorder | undefined;
  /** Grabar la próxima llamada (o la actual). Se apaga al terminar cada llamada. */
  private recordWanted = false;
  private readonly recordingsDir: string;
  private readonly cfg: AppConfig;
  private aec: EchoCanceller | undefined;
  /** Micro y altavoz en uso (descripción legible); undefined = el predeterminado del sistema. */
  devices: { source?: string; sink?: string } = {};
  /** Deja los cascos Bluetooth en el perfil que tenían al arrancar. */
  private restoreBluetooth: (() => Promise<void>) | undefined;

  constructor(cfg: AppConfig) {
    super();
    this.ua = new UserAgent(cfg);
    this.rtp = new RtpSession(cfg.rtpPort, cfg.localIp);
    this.cfg = cfg;
    this.audio = new AudioDevice(cfg.audioBackend, { source: cfg.audioSource, sink: cfg.audioSink });
    this.recordingsDir = cfg.recordingsDir;

    // El reloj de medios marca el ritmo: un paquete RTP cada 20 ms y reproducción con colchón.
    this.clock = new MediaClock(
      (pcm) => this.rtp.sendAudio(encode(this.codec, pcm)),
      (pcm) => this.audio.play(pcm),
    );
    this.audio.on('frame', (pcm16k) => {
      // Se graba en banda ancha (mejor para Whisper) y se envía a 8 kHz (lo que admite G.711).
      this.recorder?.local.write16k(pcm16k);
      this.clock.pushCaptured(this.downsampler.process(pcm16k));
    });
    this.audio.on('error', (err) => this.emit('error', err));
    this.rtp.on('audio', (payload, seq, timestamp) => {
      const pcm = decode(this.codec, payload);
      this.clock.pushReceived(pcm, performance.now(), { seq, timestamp });
      this.recorder?.remote.write(pcm);
    });
    this.rtp.on('error', (err) => this.emit('error', err));

    this.ua.on('media', (call, media) => this.startMedia(media));
    this.ua.on('ended', (_call, reason) => {
      this.stopMedia();
      this.stopRecording();
      this.recordWanted = false;
      // Si cuelga la otra persona, un tono lo deja claro (si no, solo se oye silencio).
      if (reason === REMOTE_HANGUP) void this.audio.playOnce(hangupTone());
    });
    this.ua.on('answered', () => {
      if (this.recordWanted) this.startRecording();
    });
    this.ua.on('incoming', () => this.resetCounters());

    // Reemite todos los eventos del agente.
    const events: (keyof UaEvents)[] = [
      'registered', 'unregistered', 'register-failed', 'incoming', 'progress', 'answered', 'media', 'ended', 'trace', 'error',
    ];
    for (const name of events) {
      this.ua.on(name, (...args: unknown[]) => (this.emit as (n: string, ...a: unknown[]) => boolean)(name, ...args));
    }
  }

  /** true si la cancelación de eco quedó activa. */
  async start(): Promise<boolean> {
    // Si se configuró micro o altavoz, se comprueba ahora: sin él no se arranca, para no acabar
    // hablando por otro dispositivo sin darse cuenta.
    let source = this.cfg.audioSource;
    let sink = this.cfg.audioSink;
    if (this.cfg.audioBackend === 'pw' && (source || sink)) {
      const all = await listDevices();
      if (source) {
        source = resolveDevice(source, all.sources, 'micrófono').name;
      }
      if (sink) sink = resolveDevice(sink, all.sinks, 'altavoz').name;
      ({ source, sink } = pairBluetooth(source, sink));
      if (source) this.devices.source = resolveDevice(source, all.sources, 'micrófono').description;
      if (sink) this.devices.sink = resolveDevice(sink, all.sinks, 'altavoz').description;
      this.audio.targets = { source, sink };
      if (source) {
        this.restoreBluetooth = await useHandsFree(source);
        if (this.restoreBluetooth) this.devices.source += ' (manos libres)';
      }
    }
    let aecOn = false;
    if (this.cfg.aec) {
      try {
        this.aec = new EchoCanceller();
        await this.aec.start(source, sink);
        this.audio.targets = { source: AEC_SOURCE, sink: AEC_SINK };
        aecOn = true;
      } catch (err) {
        this.aec = undefined;
        this.emit('error', new Error(`Sin cancelación de eco (${(err as Error).message.split('\n')[0]})`));
      }
    }
    try {
      await this.rtp.bind();
      await this.ua.start();
    } catch (err) {
      await this.aec?.stop(); // no dejar el módulo de eco cargado si no llegamos a arrancar
      await this.restoreBluetooth?.();
      throw err;
    }
    return aecOn;
  }

  async stop(): Promise<void> {
    this.stopMedia();
    this.stopRecording();
    await this.ua.stop();
    this.rtp.close();
    await this.aec?.stop();
    await this.restoreBluetooth?.();
  }

  dial(target: string): CallInfo {
    const call = this.ua.dial(target);
    this.resetCounters();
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

  /** Activa o desactiva la grabación de la llamada actual (o de la próxima si no hay ninguna). */
  setRecording(on: boolean): void {
    this.recordWanted = on;
    const call = this.ua.call;
    if (on && call?.state === 'active') this.startRecording();
    if (!on) this.stopRecording();
    this.emit('recording', on);
  }

  get recording(): boolean {
    return this.recordWanted;
  }

  private startRecording(): void {
    const call = this.ua.call;
    if (this.recorder || !call) return;
    this.recorder = new CallRecorder(this.recordingsDir, call.peer, call.direction);
  }

  private stopRecording(): void {
    if (!this.recorder) return;
    const info = this.recorder.close({ ...this.stats });
    this.recorder = undefined;
    this.emit('recorded', info);
  }

  get stats(): { sent: number; received: number; codec: G711Codec } & MediaStats {
    return { sent: this.rtp.sent, received: this.rtp.received, codec: this.codec, ...this.clock.stats };
  }

  private resetCounters(): void {
    this.rtp.resetCounters();
    this.clock.resetStats();
  }

  private startMedia(media: RemoteMedia): void {
    this.codec = media.codec;
    this.rtp.setRemote(media.address, media.port, media.payloadType, media.dtmfPayloadType);
    if (!this.audioOn) {
      this.audio.start();
      this.clock.start();
      this.audioOn = true;
    }
  }

  private stopMedia(): void {
    this.clock.stop();
    this.downsampler.reset();
    this.audio.stop();
    this.audioOn = false;
    this.rtp.reset();
  }
}
