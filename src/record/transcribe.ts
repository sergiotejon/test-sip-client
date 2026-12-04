// Transcripción local con whisper.cpp (`whisper-cli`): cada canal por separado y luego se
// intercalan los segmentos por tiempo, así se sabe quién dijo qué sin diarización.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface WhisperOptions {
  cmd: string;
  model: string;
  language: string;
  threads: number;
  /** Texto de contexto: orienta vocabulario y puntuación (nombres, empresa, tema…). */
  prompt?: string;
  /** Modelo Silero VAD de whisper.cpp: solo transcribe los tramos con voz. */
  vadModel?: string;
}

export function whisperArgs(opts: WhisperOptions, wav: string, outBase: string): string[] {
  const args = ['-m', opts.model, '-l', opts.language, '-t', String(opts.threads), '-np', '-sns', '-oj', '-of', outBase];
  if (opts.prompt) args.push('--prompt', opts.prompt);
  if (opts.vadModel) args.push('--vad', '-vm', opts.vadModel);
  args.push('-f', wav);
  return args;
}

export interface Segment {
  fromMs: number;
  toMs: number;
  speaker: 'local' | 'remote';
  text: string;
}

const LABEL = { local: 'Tú', remote: 'Interlocutor' } as const;

/** Whisper inventa frases sobre el silencio: los canales sin voz no se transcriben. */
export function isSilent(wav: Buffer, threshold = 300): boolean {
  const frame = 320; // 10 ms a 16 kHz
  let loud = 0;
  for (let off = 44; off + frame * 2 <= wav.length; off += frame * 2) {
    let sum = 0;
    for (let i = 0; i < frame; i++) {
      const v = wav.readInt16LE(off + i * 2);
      sum += v * v;
    }
    if (Math.sqrt(sum / frame) > threshold && ++loud >= 20) return false; // ≥ 200 ms con señal
  }
  return true;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.on('error', (err) => reject(new Error(`No se pudo ejecutar ${cmd}: ${err.message}`)));
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} terminó con código ${code}: ${stderr.trim()}`))));
  });
}

/** Lee la salida JSON de whisper-cli (`-oj`). */
export function parseWhisperJson(json: string, speaker: Segment['speaker']): Segment[] {
  const data = JSON.parse(json) as { transcription?: { offsets?: { from: number; to: number }; text?: string }[] };
  return (data.transcription ?? [])
    .map((s) => ({ fromMs: s.offsets?.from ?? 0, toMs: s.offsets?.to ?? 0, speaker, text: (s.text ?? '').trim() }))
    .filter((s) => s.text && !/^\[.*\]$|^\(.*\)$/.test(s.text)); // descarta [BLANK_AUDIO], (música)…
}

const mmss = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export function formatTranscript(segments: Segment[]): string {
  return [...segments]
    .sort((a, b) => a.fromMs - b.fromMs || (a.speaker === 'local' ? -1 : 1))
    .map((s) => `[${mmss(s.fromMs)}] ${LABEL[s.speaker]}: ${s.text}`)
    .join('\n');
}

/** Transcribe una grabación (carpeta con local.wav y remote.wav) y escribe transcript.md. */
export async function transcribeRecording(dir: string, opts: WhisperOptions): Promise<{ file: string; text: string }> {
  const segments: Segment[] = [];
  for (const speaker of ['local', 'remote'] as const) {
    const wav = path.join(dir, `${speaker}.wav`);
    if (!existsSync(wav) || isSilent(readFileSync(wav))) continue;
    const base = path.join(dir, speaker);
    await run(opts.cmd, whisperArgs(opts, wav, base));
    segments.push(...parseWhisperJson(readFileSync(`${base}.json`, 'utf8'), speaker));
  }
  const text = formatTranscript(segments);
  const file = path.join(dir, 'transcript.md');
  writeFileSync(file, `# Transcripción\n\n${text || '_(sin voz detectada)_'}\n`);
  return { file, text };
}
