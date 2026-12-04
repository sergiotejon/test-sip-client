// Reloj de medios a 20 ms. Desacopla el ritmo de red del de los dispositivos de audio:
// - Envío: el micrófono puede entregar audio a ráfagas; aquí sale un paquete cada 20 ms.
// - Recepción: buffer de jitter mínimo. Arranca con unos paquetes de colchón y reproduce uno por tick.

const TICK_MS = 20;
const FRAME_BYTES = 320; // 20 ms de PCM s16 a 8 kHz

export interface MediaClockOptions {
  /** Paquetes recibidos que se acumulan antes de empezar a reproducir (60 ms con 3). */
  prebuffer: number;
  /** Máximo de paquetes en cola en cada sentido: lo que sobra se descarta para no acumular retardo. */
  maxQueue: number;
}

export class MediaClock {
  private readonly sendQueue: Buffer[] = [];
  private readonly playQueue: Buffer[] = [];
  private playing = false;
  private pendingRx: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | undefined;
  private next = 0;
  private readonly opts: MediaClockOptions;
  private readonly onSend: (pcm: Buffer) => void;
  private readonly onPlay: (pcm: Buffer) => void;
  underruns = 0;
  dropped = 0;

  constructor(onSend: (pcm: Buffer) => void, onPlay: (pcm: Buffer) => void, opts: Partial<MediaClockOptions> = {}) {
    this.onSend = onSend;
    this.onPlay = onPlay;
    this.opts = { prebuffer: 3, maxQueue: 12, ...opts };
  }

  /** 20 ms de audio del micrófono. */
  pushCaptured(pcm: Buffer): void {
    this.enqueue(this.sendQueue, pcm);
  }

  /** Audio recibido por la red. Se trocea en bloques de 20 ms por si el otro extremo usa otro ptime. */
  pushReceived(pcm: Buffer): void {
    this.pendingRx = this.pendingRx.length ? Buffer.concat([this.pendingRx, pcm]) : pcm;
    while (this.pendingRx.length >= FRAME_BYTES) {
      this.enqueue(this.playQueue, this.pendingRx.subarray(0, FRAME_BYTES));
      this.pendingRx = this.pendingRx.subarray(FRAME_BYTES);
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
    this.playQueue.length = 0;
    this.pendingRx = Buffer.alloc(0);
    this.playing = false;
  }

  /** Ejecuta un tick a mano (para tests). */
  tick(): void {
    const out = this.sendQueue.shift();
    if (out) this.onSend(out);

    if (!this.playing && this.playQueue.length >= this.opts.prebuffer) this.playing = true;
    if (this.playing) {
      const pcm = this.playQueue.shift();
      if (pcm) {
        this.onPlay(pcm);
      } else {
        // Se vació: silencio y vuelta a acumular colchón.
        this.underruns++;
        this.playing = false;
        this.onPlay(Buffer.alloc(FRAME_BYTES));
      }
    }
  }

  private enqueue(queue: Buffer[], pcm: Buffer): void {
    queue.push(pcm);
    while (queue.length > this.opts.maxQueue) {
      queue.shift();
      this.dropped++;
    }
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
