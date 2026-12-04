// Detección de voz por energía para PCM s16 mono a 16 kHz.
// Sirve para dos cosas: dar a Whisper solo los tramos con voz (con su hora real), y descartar
// en el canal propio los tramos que son eco de la otra persona.

const RATE = 16000;
const FRAME = 320; // 20 ms

export interface Span {
  /** Muestras desde el inicio de la grabación. */
  start: number;
  end: number;
}

export interface VadOptions {
  /** Umbral mínimo absoluto de RMS. */
  minRms: number;
  /** Veces por encima del ruido de fondo para considerar voz. */
  noiseFactor: number;
  /** Silencios más cortos que esto se unen (ms). */
  mergeGapMs: number;
  /** Tramos más cortos que esto se descartan (ms). */
  minSpeechMs: number;
  /** Margen que se añade a cada lado (ms). */
  padMs: number;
  /** Tramos más largos se trocean (ms); Whisper trabaja en ventanas de 30 s. */
  maxSpanMs: number;
}

const DEFAULTS: VadOptions = { minRms: 300, noiseFactor: 3, mergeGapMs: 700, minSpeechMs: 300, padMs: 200, maxSpanMs: 25_000 };

/** RMS de cada bloque de 20 ms. */
export function frameRms(pcm: Buffer): number[] {
  const out: number[] = [];
  for (let off = 0; off + FRAME * 2 <= pcm.length; off += FRAME * 2) {
    let sum = 0;
    for (let i = 0; i < FRAME; i++) {
      const v = pcm.readInt16LE(off + i * 2);
      sum += v * v;
    }
    out.push(Math.sqrt(sum / FRAME));
  }
  return out;
}

export function speechSpans(pcm: Buffer, options: Partial<VadOptions> = {}): Span[] {
  const o = { ...DEFAULTS, ...options };
  const rms = frameRms(pcm);
  if (rms.length === 0) return [];
  const sorted = [...rms].sort((a, b) => a - b);
  const noise = sorted[Math.floor(sorted.length * 0.2)]!;
  const threshold = Math.max(o.minRms, noise * o.noiseFactor);
  const ms = (frames: number) => frames * 20;

  // Bloques con voz → tramos, uniendo silencios cortos.
  const raw: [number, number][] = [];
  for (let i = 0; i < rms.length; i++) {
    if (rms[i]! <= threshold) continue;
    const last = raw.at(-1);
    if (last && ms(i - last[1]) <= o.mergeGapMs) last[1] = i + 1;
    else raw.push([i, i + 1]);
  }

  const pad = Math.round(o.padMs / 20);
  const maxFrames = Math.round(o.maxSpanMs / 20);
  const spans: Span[] = [];
  for (const [a, b] of raw) {
    if (ms(b - a) < o.minSpeechMs) continue;
    const start = Math.max(0, a - pad);
    const end = Math.min(rms.length, b + pad);
    for (let s = start; s < end; s += maxFrames) {
      spans.push({ start: s * FRAME, end: Math.min(end, s + maxFrames) * FRAME });
    }
  }
  return spans;
}

function correlation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 5) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i]!;
    mb += b[i]!;
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]! - ma;
    const y = b[i]! - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/**
 * ¿Es este tramo del canal propio un eco del otro canal? Lo es si su envolvente de energía sigue
 * a la del otro canal con un retraso pequeño (lo que tarda en sonar por el altavoz y volver al micro)
 * y además llega claramente más baja que el original.
 */
export function isEcho(
  span: Span,
  own: number[],
  other: number[],
  { maxLagMs = 400, minCorrelation = 0.55, maxLevelRatio = 0.5 } = {},
): boolean {
  const a = Math.floor(span.start / FRAME);
  const b = Math.ceil(span.end / FRAME);
  const mine = own.slice(a, b);
  const mean = (v: number[]) => (v.length ? v.reduce((x, y) => x + y, 0) / v.length : 0);
  for (let lag = 0; lag <= maxLagMs / 20; lag++) {
    const theirs = other.slice(Math.max(0, a - lag), Math.max(0, b - lag));
    if (mean(mine) >= mean(theirs) * maxLevelRatio) continue;
    if (correlation(mine.map(Math.log1p), theirs.map(Math.log1p)) >= minCorrelation) return true;
  }
  return false;
}

export const samplesToMs = (samples: number) => Math.round((samples / RATE) * 1000);
