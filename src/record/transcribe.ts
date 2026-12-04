// Transcripción local con whisper.cpp (`whisper-cli`): cada canal por separado y luego se
// intercalan los segmentos por tiempo, así se sabe quién dijo qué sin diarización.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { frameRms, isEcho, samplesToMs, speechSpans, type VadOptions } from './vad.ts';

export interface WhisperOptions {
  cmd: string;
  model: string;
  language: string;
  threads: number;
  /** Texto de contexto: orienta vocabulario y puntuación (nombres, empresa, tema…). */
  prompt?: string;
  /** Modelo Silero VAD de whisper.cpp: solo transcribe los tramos con voz. */
  vadModel?: string;
  /** Ajustes de la detección de voz propia (para experimentar). */
  vad?: Partial<VadOptions>;
  /** Iguala el volumen de cada tramo antes de pasarlo a Whisper (por defecto, sí). */
  normalize?: boolean;
}

export function whisperArgs(opts: WhisperOptions, files: string[]): string[] {
  // Varios -f en una sola ejecución: el modelo se carga una vez; cada salida va a <fichero>.json.
  const args = ['-m', opts.model, '-l', opts.language, '-t', String(opts.threads), '-np', '-sns', '-oj'];
  if (opts.prompt) args.push('--prompt', opts.prompt);
  if (opts.vadModel) args.push('--vad', '-vm', opts.vadModel);
  for (const f of files) args.push('-f', f);
  return args;
}

export interface Segment {
  fromMs: number;
  toMs: number;
  speaker: 'local' | 'remote';
  text: string;
}

const LABEL = { local: 'Tú', remote: 'Interlocutor' } as const;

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
// Lo que Whisper suele inventar con ruido o tramos casi vacíos: marcas, muletillas sueltas y las
// coletillas de subtítulos con las que se entrenó.
const HALLUCINATIONS =
  /^(gracias\.?|muchas gracias\.?|aplausos\.?|m[uú]sica\.?|risas\.?|subt[ií]tulos.*|.*amara\.org.*|¡?gracias por ver.*|suscr[ií]bete.*)$/i;

export function isNoise(text: string): boolean {
  const t = text.trim();
  if (/^\[.*\]$|^\(.*\)$|^\*.*\*$/.test(t)) return true; // [BLANK_AUDIO], (música)…
  if (HALLUCINATIONS.test(t.replace(/^[¡¿\s]+|[!?\s]+$/g, ''))) return true; // «¡Gracias!»
  const letters = t.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  return letters.length <= 1 || /^(e+h*|é+|a+h*|m+|h?u+m*|ah+|oh+)$/.test(letters); // «É...», «Eh», «Mmm»
}

export function parseWhisperJson(json: string, speaker: Segment['speaker']): Segment[] {
  const data = JSON.parse(json) as { transcription?: { offsets?: { from: number; to: number }; text?: string }[] };
  return (data.transcription ?? [])
    .map((s) => ({ fromMs: s.offsets?.from ?? 0, toMs: s.offsets?.to ?? 0, speaker, text: (s.text ?? '').trim() }))
    .filter((s) => s.text && !isNoise(s.text));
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

/** Transcribe una grabación (carpeta con local.wav y remote.wav) y escribe transcript.md y transcript.json. */
export async function transcribeRecording(
  dir: string,
  opts: WhisperOptions,
): Promise<{ file: string; text: string; segments: Segment[]; echoDropped: number }> {
  const pcm: Partial<Record<Segment['speaker'], Buffer>> = {};
  for (const speaker of ['local', 'remote'] as const) {
    const wav = path.join(dir, `${speaker}.wav`);
    if (existsSync(wav)) pcm[speaker] = readFileSync(wav).subarray(44);
  }
  const rms = {
    local: pcm.local ? frameRms(pcm.local) : [],
    remote: pcm.remote ? frameRms(pcm.remote) : [],
  };

  const segDir = path.join(dir, 'segments');
  rmSync(segDir, { recursive: true, force: true });
  mkdirSync(segDir, { mode: 0o700 });
  const segments: Segment[] = [];
  let echoDropped = 0;
  try {
    for (const speaker of ['local', 'remote'] as const) {
      const audio = pcm[speaker];
      if (!audio) continue;
      let spans = speechSpans(audio, opts.vad);
      // El micro del PC capta lo que suena por los altavoces: esos tramos no son tuyos.
      if (speaker === 'local' && rms.remote.length) {
        const kept = spans.filter((s) => !isEcho(s, rms.local, rms.remote));
        echoDropped = spans.length - kept.length;
        spans = kept;
      }
      if (spans.length === 0) continue;
      // Cada tramo con voz va en su propio WAV: así cada frase conserva su hora real.
      const files = spans.map((span, i) => {
        const file = path.join(segDir, `${speaker}-${String(i).padStart(4, '0')}.wav`);
        const chunk = audio.subarray(span.start * 2, span.end * 2);
        writeWav(file, opts.normalize === false ? chunk : normalize(chunk));
        return file;
      });
      await run(opts.cmd, whisperArgs(opts, files));
      files.forEach((file, i) => {
        const offset = samplesToMs(spans[i]!.start);
        const parsed = parseWhisperJson(readFileSync(`${file}.json`, 'utf8'), speaker);
        // Una sola entrada por tramo: las marcas internas de Whisper no son fiables.
        const text = parsed.map((p) => p.text).join(' ').trim();
        if (text) segments.push({ fromMs: offset, toMs: samplesToMs(spans[i]!.end), speaker, text });
      });
    }
  } finally {
    rmSync(segDir, { recursive: true, force: true });
  }

  const text = formatTranscript(segments);
  const file = path.join(dir, 'transcript.md');
  writeFileSync(file, `# Transcripción\n\n${text || '_(sin voz detectada)_'}\n`);
  const sorted = [...segments].sort((a, b) => a.fromMs - b.fromMs);
  writeFileSync(
    path.join(dir, 'transcript.json'),
    JSON.stringify({ language: opts.language, model: path.basename(opts.model), segments: sorted }, null, 2) + '\n',
  );
  return { file, text, segments: sorted, echoDropped };
}

/** Lleva el tramo a un nivel de voz estándar (~-20 dBFS RMS), sin pasarse de x8 ni saturar. */
export function normalize(pcm: Buffer, targetRms = 3300, maxGain = 8): Buffer {
  const n = pcm.length >> 1;
  if (n === 0) return pcm;
  let sum = 0;
  let peak = 1;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
    peak = Math.max(peak, Math.abs(v));
  }
  const rms = Math.sqrt(sum / n) || 1;
  const gain = Math.min(maxGain, targetRms / rms, 32000 / peak);
  if (gain <= 1.05 && gain >= 0.95) return pcm;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(pcm.readInt16LE(i * 2) * gain), i * 2);
  return out;
}

function writeWav(file: string, pcm: Buffer): void {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([h, pcm]));
}
