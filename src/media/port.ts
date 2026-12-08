// Origen y destino del audio de una llamada, separado del teléfono.
// El CLI usa el micro y el altavoz del sistema (SystemAudio); la pasarela WebRTC usa la pista
// del navegador (WebRtcAudio). Phone no sabe cuál tiene delante.

export interface AudioPort {
  /** Frecuencia de los bloques que entrega `onFrame`: 16 kHz (sistema) u 8 kHz (pasarela). */
  readonly captureRate: 8000 | 16000;
  /** Micro y altavoz en uso, en texto legible; vacío si no aplica. */
  readonly devices: { source?: string; sink?: string };
  /** Antes de registrarse. Devuelve true si la cancelación de eco quedó activa. */
  prepare(): Promise<boolean>;
  /** Al apagar el teléfono: deja el sistema como estaba. */
  dispose(): Promise<void>;
  /** Empieza y termina el audio de una llamada. */
  start(): void;
  stop(): void;
  /** 20 ms de PCM s16le mono a 8 kHz recibidos de la línea. */
  play(pcm8k: Buffer): void;
  /** Un audio corto fuera de llamada (p. ej. el tono al colgar el otro extremo). */
  playOnce(pcm8k: Buffer): Promise<void>;
  /** 20 ms de PCM s16le mono a `captureRate`. */
  onFrame(cb: (pcm: Buffer) => void): void;
  onError(cb: (err: Error) => void): void;
}
