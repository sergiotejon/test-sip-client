// Conversión de 16 kHz a 8 kHz para enviar por RTP la voz que se captura (y graba) en banda ancha.
// Filtro paso bajo FIR (sinc con ventana de Hamming, corte a 3,6 kHz) y diezmado x2, con estado
// entre bloques para que no haya clics en las uniones.

const TAPS = 31;

function designLowpass(taps: number, cutoffHz: number, rate: number): Float64Array {
  const h = new Float64Array(taps);
  const fc = cutoffHz / rate;
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    h[i] = sinc * window;
    sum += h[i]!;
  }
  for (let i = 0; i < taps; i++) h[i]! /= sum; // ganancia 1 en continua
  return h;
}

const LOWPASS = designLowpass(TAPS, 3600, 16000);

export class Downsampler16to8 {
  private history = new Float64Array(TAPS - 1);

  /** PCM s16le a 16 kHz → PCM s16le a 8 kHz (la mitad de muestras). */
  process(pcm16k: Buffer): Buffer {
    const n = pcm16k.length >> 1;
    const input = new Float64Array(TAPS - 1 + n);
    input.set(this.history);
    for (let i = 0; i < n; i++) input[TAPS - 1 + i] = pcm16k.readInt16LE(i * 2);
    const outSamples = n >> 1;
    const out = Buffer.alloc(outSamples * 2);
    for (let o = 0; o < outSamples; o++) {
      const end = TAPS - 1 + o * 2 + 1; // muestra más reciente incluida
      let acc = 0;
      for (let k = 0; k < TAPS; k++) acc += LOWPASS[k]! * input[end - 1 - k]!;
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(acc))), o * 2);
    }
    this.history = input.slice(input.length - (TAPS - 1));
    return out;
  }

  reset(): void {
    this.history.fill(0);
  }
}
