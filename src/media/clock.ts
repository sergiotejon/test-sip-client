// Ritmo del audio en los dos sentidos.
// - Envío: el micrófono puede entregar audio a ráfagas; aquí sale un paquete cada 20 ms con un
//   reloj propio.
// - Recepción: NO se marca el ritmo con un reloj propio. Dos relojes (el nuestro y el de la tarjeta
//   de sonido) nunca van iguales y eso provoca cortes. Se acumula un colchón inicial, se entrega de
//   golpe y a partir de ahí cada paquete va directo al reproductor, cuyo búfer hace de colchón.

const TICK_MS = 20;
const FRAME_BYTES = 320; // 20 ms de PCM s16 a 8 kHz

export interface MediaClockOptions {
  /** Bloques de 20 ms que se acumulan antes de empezar a reproducir (120 ms con 6). */
  prebuffer: number;
  /** Máximo de bloques en la cola de envío: lo que sobra se descarta para no acumular retardo. */
  maxQueue: number;
}

export interface MediaStats {
  /** Bloques del micrófono descartados por acumularse demasiado. */
  dropped: number;
  /** Veces que el audio recibido tardó más de 60 ms en llegar respecto al anterior. */
  lateArrivals: number;
  /** Mayor espera entre dos paquetes recibidos (ms). */
  maxGapMs: number;
}

export class MediaClock {
  private readonly sendQueue: Buffer[] = [];
  private readonly prebuffer: Buffer[] = [];
  private playing = false;
  private pendingRx: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | undefined;
  private next = 0;
  private lastRx = 0;
  private readonly opts: MediaClockOptions;
  private readonly onSend: (pcm: Buffer) => void;
  private readonly onPlay: (pcm: Buffer) => void;
  stats: MediaStats = { dropped: 0, lateArrivals: 0, maxGapMs: 0 };

  constructor(onSend: (pcm: Buffer) => void, onPlay: (pcm: Buffer) => void, opts: Partial<MediaClockOptions> = {}) {
    this.onSend = onSend;
    this.onPlay = onPlay;
    this.opts = { prebuffer: 6, maxQueue: 12, ...opts };
  }

  /** 20 ms de audio del micrófono. */
  pushCaptured(pcm: Buffer): void {
    this.sendQueue.push(pcm);
    while (this.sendQueue.length > this.opts.maxQueue) {
      this.sendQueue.shift();
      this.stats.dropped++;
    }
  }

  /** Audio recibido por la red. Se trocea en bloques de 20 ms por si el otro extremo usa otro ptime. */
  pushReceived(pcm: Buffer, now = performance.now()): void {
    if (this.lastRx) {
      const gap = now - this.lastRx;
      if (gap > 60) this.stats.lateArrivals++;
      this.stats.maxGapMs = Math.max(this.stats.maxGapMs, Math.round(gap));
    }
    this.lastRx = now;

    this.pendingRx = this.pendingRx.length ? Buffer.concat([this.pendingRx, pcm]) : pcm;
    while (this.pendingRx.length >= FRAME_BYTES) {
      const frame = this.pendingRx.subarray(0, FRAME_BYTES);
      this.pendingRx = this.pendingRx.subarray(FRAME_BYTES);
      if (this.playing) {
        this.onPlay(frame);
        continue;
      }
      this.prebuffer.push(frame);
      if (this.prebuffer.length >= this.opts.prebuffer) {
        this.playing = true;
        for (const f of this.prebuffer.splice(0)) this.onPlay(f);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.next = performance.now() + TICK_MS;
    this.schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sendQueue.length = 0;
    this.prebuffer.length = 0;
    this.pendingRx = Buffer.alloc(0);
    this.playing = false;
    this.lastRx = 0;
  }

  resetStats(): void {
    this.stats = { dropped: 0, lateArrivals: 0, maxGapMs: 0 };
  }

  /** Un tick de envío (público para los tests). */
  tick(): void {
    const out = this.sendQueue.shift();
    if (out) this.onSend(out);
  }

  /** Programa los ticks contra el reloj absoluto para que no deriven con los retrasos de setTimeout. */
  private schedule(): void {
    const delay = Math.max(0, this.next - performance.now());
    this.timer = setTimeout(() => {
      const now = performance.now();
      let ticks = 0;
      while (this.next <= now && ticks < 5) {
        this.tick();
        this.next += TICK_MS;
        ticks++;
      }
      if (this.next <= now) this.next = now + TICK_MS; // tras una pausa larga, no recuperar a ráfagas
      if (this.timer) this.schedule();
    }, delay);
  }
}
