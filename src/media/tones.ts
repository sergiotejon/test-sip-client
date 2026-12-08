// Tonos de aviso en PCM s16le mono a 8 kHz.

const RATE = 8000;

/**
 * Tono de línea colgada: 425 Hz, 200 ms sí y 200 ms no (el de ocupado en España), `beeps` veces.
 * Con rampas de 5 ms para que no haga clic.
 */
export function hangupTone(beeps = 4, amplitude = 8000): Buffer {
  const on = RATE * 0.2;
  const off = RATE * 0.2;
  const ramp = RATE * 0.005;
  const out = Buffer.alloc((on + off) * beeps * 2);
  for (let b = 0; b < beeps; b++) {
    const start = b * (on + off);
    for (let i = 0; i < on; i++) {
      const env = Math.min(1, i / ramp, (on - 1 - i) / ramp);
      out.writeInt16LE(Math.round(amplitude * env * Math.sin((2 * Math.PI * 425 * i) / RATE)), (start + i) * 2);
    }
  }
  return out;
}
