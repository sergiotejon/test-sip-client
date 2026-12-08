// Micrófono y altavoz del sistema en PCM s16le mono a 8 kHz, a través de procesos externos:
// pw-cat (PipeWire) o arecord/aplay (ALSA).

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

export type AudioBackend = 'pw' | 'alsa';

// El micro se captura a 16 kHz (banda ancha, para grabar y transcribir mejor) y el altavoz
// reproduce a 8 kHz (lo que llega por la línea).
export const CAPTURE_RATE = 16000;
const PLAYBACK_RATE = 8000;
const FRAME_BYTES = (CAPTURE_RATE / 50) * 2; // 20 ms

export interface AudioTargets {
  /** Nombre del micrófono de PipeWire (node.name); sin él, el predeterminado. */
  source?: string;
  /** Nombre del altavoz de PipeWire (node.name); sin él, el predeterminado. */
  sink?: string;
}

function commands(backend: AudioBackend, targets: AudioTargets): { rec: [string, string[]]; play: [string, string[]] } {
  if (backend === 'alsa') {
    // Periodos de 20 ms: sin ellos arecord entrega bloques de 128 ms.
    const args = (rate: number) => ['-q', '-t', 'raw', '-f', 'S16_LE', '-r', String(rate), '-c', '1', '--period-time=20000', '--buffer-time=80000'];
    return { rec: ['arecord', args(CAPTURE_RATE)], play: ['aplay', args(PLAYBACK_RATE)] };
  }
  // pw-cat escribe en stdout con búfer de stdio: sin stdbuf entrega bloques de 4096 bytes cada 256 ms
  // y el RTP sale a ráfagas, que el otro extremo oye como voz robótica.
  const args = (rate: number) => ['--raw', '--format', 's16', '--rate', String(rate), '--channels', '1'];
  // Con un dispositivo elegido, que PipeWire no mueva el audio a otro si ese desaparece
  // (p. ej. al apagar unos cascos Bluetooth): mejor cortar que sonar por los altavoces.
  const target = (name?: string) =>
    name ? ['--target', name, '-P', '{ node.dont-fallback = true node.dont-reconnect = true node.dont-move = true }'] : [];
  return {
    rec: ['stdbuf', ['-o0', 'pw-cat', '--record', ...target(targets.source), ...args(CAPTURE_RATE), '--latency', '20ms', '-']],
    // Más margen al reproducir: su búfer es el colchón contra el jitter de la red.
    play: ['stdbuf', ['-i0', 'pw-cat', '--playback', ...target(targets.sink), ...args(PLAYBACK_RATE), '--latency', '60ms', '-']],
  };
}

export interface AudioEvents {
  /** 20 ms de audio del micrófono (640 bytes PCM s16le a 16 kHz). */
  frame: [pcm: Buffer];
  error: [err: Error];
}

export class AudioDevice extends EventEmitter<AudioEvents> {
  private recorder: ChildProcess | undefined;
  private player: ChildProcess | undefined;
  private pending: Buffer = Buffer.alloc(0);
  private readonly backend: AudioBackend;
  /** Se puede cambiar antes de cada llamada (p. ej. para usar los dispositivos con cancelación de eco). */
  targets: AudioTargets;

  constructor(backend: AudioBackend, targets: AudioTargets = {}) {
    super();
    this.backend = backend;
    this.targets = targets;
  }

  start(): void {
    if (this.recorder) return;
    const { rec, play } = commands(this.backend, this.targets);
    this.recorder = spawn(rec[0], rec[1], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.player = spawn(play[0], play[1], { stdio: ['pipe', 'ignore', 'ignore'] });
    for (const proc of [this.recorder, this.player]) {
      proc.on('error', (err) => this.emit('error', err));
    }
    this.player.stdin?.on('error', () => {}); // el reproductor puede cerrarse antes que nosotros
    this.recorder.stdout?.on('data', (chunk: Buffer) => {
      this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
      while (this.pending.length >= FRAME_BYTES) {
        this.emit('frame', this.pending.subarray(0, FRAME_BYTES));
        this.pending = this.pending.subarray(FRAME_BYTES);
      }
    });
  }

  /** Reproduce un audio corto a 8 kHz con su propio proceso, aunque no haya llamada (p. ej. un tono). */
  playOnce(pcm: Buffer): Promise<void> {
    const { play } = commands(this.backend, this.targets);
    return new Promise((resolve) => {
      const proc = spawn(play[0], play[1], { stdio: ['pipe', 'ignore', 'ignore'] });
      proc.on('error', (err) => {
        this.emit('error', err);
        resolve();
      });
      proc.on('close', () => resolve());
      proc.stdin?.on('error', () => {});
      proc.stdin?.end(pcm);
    });
  }

  play(pcm: Buffer): void {
    const stdin = this.player?.stdin;
    if (stdin && !stdin.destroyed && stdin.writableLength < 16000) stdin.write(pcm); // descarta si se acumula > 0,5 s
  }

  stop(): void {
    this.recorder?.kill();
    this.player?.stdin?.end();
    this.player?.kill();
    this.recorder = undefined;
    this.player = undefined;
    this.pending = Buffer.alloc(0);
  }
}
