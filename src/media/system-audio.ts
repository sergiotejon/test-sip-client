// Micro y altavoz del sistema como AudioPort: PipeWire o ALSA, con cancelación de eco y cascos
// Bluetooth opcionales. Es lo que antes hacía Phone por dentro.

import { AudioDevice, CAPTURE_RATE } from './audio.ts';
import { AEC_SINK, AEC_SOURCE, EchoCanceller, listDevices, resolveDevice } from './aec.ts';
import { pairBluetooth, useHandsFree } from './bluetooth.ts';
import type { AudioPort } from './port.ts';
import type { AppConfig } from '../config.ts';

type SystemAudioConfig = Pick<AppConfig, 'audioBackend' | 'audioSource' | 'audioSink' | 'aec'>;

export class SystemAudio implements AudioPort {
  readonly captureRate = CAPTURE_RATE as 16000;
  readonly devices: { source?: string; sink?: string } = {};
  private readonly device: AudioDevice;
  private readonly cfg: SystemAudioConfig;
  private aec: EchoCanceller | undefined;
  /** Deja los cascos Bluetooth en el perfil que tenían al arrancar. */
  private restoreBluetooth: (() => Promise<void>) | undefined;
  private errorCb: (err: Error) => void = () => {};

  constructor(cfg: SystemAudioConfig) {
    this.cfg = cfg;
    this.device = new AudioDevice(cfg.audioBackend, { source: cfg.audioSource, sink: cfg.audioSink });
  }

  onFrame(cb: (pcm: Buffer) => void): void {
    this.device.on('frame', cb);
  }

  onError(cb: (err: Error) => void): void {
    this.errorCb = cb;
    this.device.on('error', cb);
  }

  async prepare(): Promise<boolean> {
    // Si se configuró micro o altavoz, se comprueba ahora: sin él no se arranca, para no acabar
    // hablando por otro dispositivo sin darse cuenta.
    let source = this.cfg.audioSource;
    let sink = this.cfg.audioSink;
    if (this.cfg.audioBackend === 'pw' && (source || sink)) {
      const all = await listDevices();
      if (source) source = resolveDevice(source, all.sources, 'micrófono').name;
      if (sink) sink = resolveDevice(sink, all.sinks, 'altavoz').name;
      ({ source, sink } = pairBluetooth(source, sink));
      if (source) this.devices.source = resolveDevice(source, all.sources, 'micrófono').description;
      if (sink) this.devices.sink = resolveDevice(sink, all.sinks, 'altavoz').description;
      this.device.targets = { source, sink };
      if (source) {
        this.restoreBluetooth = await useHandsFree(source);
        if (this.restoreBluetooth) this.devices.source += ' (manos libres)';
      }
    }
    if (!this.cfg.aec) return false;
    try {
      this.aec = new EchoCanceller();
      await this.aec.start(source, sink);
      this.device.targets = { source: AEC_SOURCE, sink: AEC_SINK };
      return true;
    } catch (err) {
      this.aec = undefined;
      this.errorCb(new Error(`Sin cancelación de eco (${(err as Error).message.split('\n')[0]})`));
      return false;
    }
  }

  async dispose(): Promise<void> {
    this.device.stop();
    await this.aec?.stop();
    this.aec = undefined;
    await this.restoreBluetooth?.();
    this.restoreBluetooth = undefined;
  }

  start(): void {
    this.device.start();
  }

  stop(): void {
    this.device.stop();
  }

  play(pcm8k: Buffer): void {
    this.device.play(pcm8k);
  }

  playOnce(pcm8k: Buffer): Promise<void> {
    return this.device.playOnce(pcm8k);
  }
}
