// Tasa de error por palabra (WER) de una transcripción frente a un texto de referencia.
// Uso: npm run wer -- <carpeta de grabación> <referencia.md>
// La referencia tiene líneas «Tú: …» e «Interlocutor: …» (ver docs/prueba-lectura.md).

import { readFileSync } from 'node:fs';
import path from 'node:path';

type Speaker = 'local' | 'remote';

/** Minúsculas, sin puntuación ni tildes: se mide lo que se dijo, no cómo se escribió. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Distancia de edición entre listas de palabras: sustituciones + borrados + inserciones. */
export function editDistance(ref: string[], hyp: string[]): number {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[hyp.length]!;
}

export function wer(reference: string, hypothesis: string): number {
  const ref = words(reference);
  return ref.length ? editDistance(ref, words(hypothesis)) / ref.length : 0;
}

if (import.meta.main) {
  const [dir, refFile] = process.argv.slice(2);
  if (!dir || !refFile) {
    console.error('Uso: npm run wer -- <carpeta de grabación> <referencia.md>');
    process.exit(1);
  }
  const reference: Record<Speaker, string[]> = { local: [], remote: [] };
  for (const line of readFileSync(refFile, 'utf8').split('\n')) {
    const m = /^(Tú|Interlocutor):\s*(.+)$/.exec(line.trim());
    if (m) reference[m[1] === 'Tú' ? 'local' : 'remote'].push(m[2]!);
  }
  const { segments, model } = JSON.parse(readFileSync(path.join(dir, 'transcript.json'), 'utf8')) as {
    model: string;
    segments: { speaker: Speaker; text: string }[];
  };
  console.log(`Modelo: ${model}`);
  let errors = 0;
  let total = 0;
  for (const speaker of ['local', 'remote'] as const) {
    const ref = reference[speaker].join(' ');
    const hyp = segments.filter((s) => s.speaker === speaker).map((s) => s.text).join(' ');
    const n = words(ref).length;
    const e = editDistance(words(ref), words(hyp));
    errors += e;
    total += n;
    console.log(`${speaker === 'local' ? 'Tú          ' : 'Interlocutor'}  WER ${((e / (n || 1)) * 100).toFixed(1)} %  (${e} errores / ${n} palabras)`);
  }
  console.log(`Total         WER ${((errors / (total || 1)) * 100).toFixed(1)} %`);
}
