// G.711 A-law (PCMA) y µ-law (PCMU): conversión entre PCM lineal de 16 bits y 8 bits.
// Algoritmo de referencia de Sun (g711.c), con tablas precalculadas para decodificar.

const SEG_AEND = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];
const SEG_UEND = [0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff];
const BIAS = 0x84;
const CLIP = 8159;

function segment(value: number, table: number[]): number {
  for (let i = 0; i < table.length; i++) {
    if (value <= table[i]!) return i;
  }
  return table.length;
}

export function linearToAlaw(sample: number): number {
  let pcm = sample >> 3;
  let mask: number;
  if (pcm >= 0) {
    mask = 0xd5;
  } else {
    mask = 0x55;
    pcm = -pcm - 1;
  }
  const seg = segment(pcm, SEG_AEND);
  if (seg >= 8) return 0x7f ^ mask;
  let aval = seg << 4;
  aval |= seg < 2 ? (pcm >> 1) & 0x0f : (pcm >> seg) & 0x0f;
  return aval ^ mask;
}

function alawToLinearSlow(value: number): number {
  const a = value ^ 0x55;
  let t = (a & 0x0f) << 4;
  const seg = (a & 0x70) >> 4;
  if (seg === 0) t += 8;
  else if (seg === 1) t += 0x108;
  else t = (t + 0x108) << (seg - 1);
  return a & 0x80 ? t : -t;
}

export function linearToUlaw(sample: number): number {
  let pcm = sample >> 2;
  let mask: number;
  if (pcm < 0) {
    pcm = -pcm;
    mask = 0x7f;
  } else {
    mask = 0xff;
  }
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS >> 2;
  const seg = segment(pcm, SEG_UEND);
  if (seg >= 8) return 0x7f ^ mask;
  const uval = (seg << 4) | ((pcm >> (seg + 1)) & 0x0f);
  return uval ^ mask;
}

function ulawToLinearSlow(value: number): number {
  const u = ~value & 0xff;
  let t = ((u & 0x0f) << 3) + BIAS;
  t <<= (u & 0x70) >> 4;
  return u & 0x80 ? BIAS - t : t - BIAS;
}

const ALAW_TABLE = Int16Array.from({ length: 256 }, (_, i) => alawToLinearSlow(i));
const ULAW_TABLE = Int16Array.from({ length: 256 }, (_, i) => ulawToLinearSlow(i));

export type G711Codec = 'PCMA' | 'PCMU';

/** PCM s16le (Buffer) → G.711 (1 byte por muestra). */
export function encode(codec: G711Codec, pcm: Buffer): Buffer {
  const samples = pcm.length >> 1;
  const out = Buffer.allocUnsafe(samples);
  const fn = codec === 'PCMA' ? linearToAlaw : linearToUlaw;
  for (let i = 0; i < samples; i++) out[i] = fn(pcm.readInt16LE(i * 2));
  return out;
}

/** G.711 → PCM s16le (Buffer). */
export function decode(codec: G711Codec, data: Buffer): Buffer {
  const table = codec === 'PCMA' ? ALAW_TABLE : ULAW_TABLE;
  const out = Buffer.allocUnsafe(data.length * 2);
  for (let i = 0; i < data.length; i++) out.writeInt16LE(table[data[i]!]!, i * 2);
  return out;
}
