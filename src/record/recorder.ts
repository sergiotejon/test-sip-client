// Grabación de una llamada en dos WAV mono a 16 kHz (lo que pide whisper.cpp): uno por canal.
// Cada canal se alinea con el reloj de pared para que los tiempos de ambos coincidan.

import { closeSync, existsSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';

const RATE = 16000;
const MAX_GAP_SAMPLES = RATE / 10; // si un canal se retrasa más de 100 ms, se rellena con silencio

function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** 8 kHz → 16 kHz por interpolación lineal. */
export function upsample2x(pcm8k: Buffer): Buffer {
  const n = pcm8k.length >> 1;
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const a = pcm8k.readInt16LE(i * 2);
    const b = i + 1 < n ? pcm8k.readInt16LE((i + 1) * 2) : a;
    out.writeInt16LE(a, i * 4);
    out.writeInt16LE((a + b) >> 1, i * 4 + 2);
  }
  return out;
}

class ChannelWriter {
  private readonly fd: number;
  private samples = 0;
  private readonly startedAt: number;

  constructor(file: string, startedAt: number) {
    this.fd = openSync(file, 'wx');
    this.startedAt = startedAt;
    writeSync(this.fd, wavHeader(0));
  }

  /** Audio a 8 kHz (lo que llega por la línea): se sube a 16 kHz. */
  write(pcm8k: Buffer): void {
    this.write16k(upsample2x(pcm8k));
  }

  /** Audio ya a 16 kHz (el micrófono en banda ancha). */
  write16k(chunk: Buffer): void {
    const chunkSamples = chunk.length >> 1;
    const elapsed = Math.floor(((Date.now() - this.startedAt) / 1000) * RATE);
    // Nunca más audio que tiempo real (+1 s de margen): un emisor que inunde no llena el disco.
    if (this.samples + chunkSamples > elapsed + RATE) return;
    const expectedStart = elapsed - chunkSamples;
    const gap = expectedStart - this.samples;
    if (gap > MAX_GAP_SAMPLES) {
      writeSync(this.fd, Buffer.alloc(gap * 2));
      this.samples += gap;
    }
    writeSync(this.fd, chunk);
    this.samples += chunkSamples;
  }

  close(): void {
    writeSync(this.fd, wavHeader(this.samples * 2), 0, 44, 0);
    closeSync(this.fd);
  }
}

export interface RecordingInfo {
  dir: string;
  peer: string;
  direction: 'in' | 'out';
  startedAt: string;
  endedAt?: string;
  /** Estadísticas de red y audio de la llamada, para diagnosticar. */
  stats?: object;
}

export class CallRecorder {
  readonly dir: string;
  readonly local: ChannelWriter;
  readonly remote: ChannelWriter;
  private readonly info: RecordingInfo;

  constructor(baseDir: string, peer: string, direction: 'in' | 'out') {
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    // El peer viene de la red: solo dejamos caracteres seguros para un nombre de carpeta.
    const safePeer = peer.replace(/^sip:/, '').replace(/@.*$/, '').replace(/[^0-9A-Za-z+]/g, '_').slice(0, 32) || 'desconocido';
    const name = `${stamp}-${direction === 'in' ? 'entrante' : 'saliente'}-${safePeer}`;
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    let dir = path.resolve(baseDir, name);
    for (let n = 2; existsSync(dir); n++) dir = path.resolve(baseDir, `${name}-${n}`); // nunca sobrescribir
    mkdirSync(dir, { mode: 0o700 });
    this.dir = dir;
    const t0 = now.getTime();
    this.local = new ChannelWriter(path.join(this.dir, 'local.wav'), t0);
    this.remote = new ChannelWriter(path.join(this.dir, 'remote.wav'), t0);
    this.info = { dir: this.dir, peer: safePeer, direction, startedAt: now.toISOString() };
  }

  close(stats?: object): RecordingInfo {
    if (stats) this.info.stats = stats;
    this.local.close();
    this.remote.close();
    this.info.endedAt = new Date().toISOString();
    writeFileSync(path.join(this.dir, 'meta.json'), JSON.stringify(this.info, null, 2) + '\n');
    return this.info;
  }
}
