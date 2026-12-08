// La pista de audio de un navegador como AudioPort: la pasarela WebRTC ↔ SIP.
// Se negocia solo G.711 (PCMU/PCMA) en el lado WebRTC, así no hace falta Opus ni remuestrear:
// lo que llega del navegador va tal cual a 8 kHz hacia la línea, y al revés.
// La pasarela hace la oferta (werift) y el navegador contesta. Sin trickle ICE: la oferta y la
// respuesta llevan ya todos sus candidatos.

import { randomInt } from 'node:crypto';
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
  usePCMA,
  usePCMU,
  type RTCIceServer,
} from 'werift';
import { decode, encode, type G711Codec } from './g711.ts';
import type { AudioPort } from './port.ts';

const FRAME_BYTES = 320; // 20 ms de PCM s16 a 8 kHz
const SAMPLES = 160;
const PT_CODEC: Record<number, G711Codec> = { 0: 'PCMU', 8: 'PCMA' };

export type PeerState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

export interface WebRtcAudioOptions {
  iceServers?: RTCIceServer[];
  /** 'relay' fuerza el paso por TURN (para medir TURN sobre TCP/TLS). */
  iceTransportPolicy?: 'all' | 'relay';
}

export class WebRtcAudio implements AudioPort {
  readonly captureRate = 8000 as const;
  readonly devices = { source: 'navegador', sink: 'navegador' };
  private pc: RTCPeerConnection | undefined;
  private track: MediaStreamTrack | undefined;
  private payloadType = 0;
  private codec: G711Codec = 'PCMU';
  private readonly ssrc = randomInt(1, 2 ** 32 - 1);
  private seq = randomInt(0, 2 ** 16);
  private timestamp = randomInt(0, 2 ** 32);
  private pending: Buffer = Buffer.alloc(0);
  /** Solo hay audio hacia la línea durante una llamada (entre start y stop). */
  private inCall = false;
  // Varios oyentes por evento: Phone, la pasarela y el log se suscriben por separado.
  private readonly frameCbs: ((pcm: Buffer) => void)[] = [];
  private readonly errorCbs: ((err: Error) => void)[] = [];
  private readonly stateCbs: ((state: PeerState) => void)[] = [];
  private readonly opts: WebRtcAudioOptions;

  constructor(opts: WebRtcAudioOptions = {}) {
    this.opts = opts;
  }

  onFrame(cb: (pcm: Buffer) => void): void {
    this.frameCbs.push(cb);
  }

  onError(cb: (err: Error) => void): void {
    this.errorCbs.push(cb);
  }

  /** Estado de la conexión con el navegador. */
  onPeerState(cb: (state: PeerState) => void): void {
    this.stateCbs.push(cb);
  }

  get peerState(): PeerState {
    return (this.pc?.connectionState as PeerState | undefined) ?? 'closed';
  }

  /** Nueva sesión con el navegador: cierra la anterior y devuelve la oferta SDP. */
  async createOffer(): Promise<string> {
    await this.closePeer();
    const pc = new RTCPeerConnection({
      codecs: { audio: [usePCMU(), usePCMA()], video: [] },
      iceServers: this.opts.iceServers ?? [],
      iceTransportPolicy: this.opts.iceTransportPolicy ?? 'all',
      iceUseDefaultStunServer: false, // no consultar servidores STUN de terceros sin pedirlo
    });
    this.pc = pc;
    const track = new MediaStreamTrack({ kind: 'audio' });
    this.track = track;
    const transceiver = pc.addTransceiver(track, { direction: 'sendrecv' });
    transceiver.onTrack.subscribe((remote) => {
      remote.onReceiveRtp.subscribe((rtp) => this.onRtp(rtp));
    });
    pc.connectionStateChange.subscribe((state) => {
      if (pc === this.pc) for (const cb of this.stateCbs) cb(state); // los avisos de una sesión ya sustituida no cuentan
    });
    await pc.setLocalDescription(await pc.createOffer());
    await waitGathering(pc);
    return pc.localDescription!.sdp;
  }

  async acceptAnswer(sdp: string): Promise<void> {
    if (!this.pc) throw new Error('No hay ninguna sesión con el navegador');
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    const chosen = this.pc.getTransceivers()[0]?.sender.codec;
    const pt = chosen?.payloadType;
    if (pt === undefined || !PT_CODEC[pt]) {
      await this.closePeer();
      throw new Error('El navegador no aceptó G.711 (PCMU/PCMA)');
    }
    this.payloadType = pt;
    this.codec = PT_CODEC[pt]!;
  }

  async prepare(): Promise<boolean> {
    return false; // la cancelación de eco la hace el navegador
  }

  async dispose(): Promise<void> {
    this.inCall = false;
    await this.closePeer();
  }

  start(): void {
    this.inCall = true;
    this.pending = Buffer.alloc(0);
  }

  stop(): void {
    this.inCall = false;
    this.pending = Buffer.alloc(0);
  }

  play(pcm8k: Buffer): void {
    if (!this.track || this.peerState !== 'connected') return;
    for (let off = 0; off + FRAME_BYTES <= pcm8k.length; off += FRAME_BYTES) {
      const header = new RtpHeader({
        payloadType: this.payloadType,
        sequenceNumber: this.seq,
        timestamp: this.timestamp,
        ssrc: this.ssrc,
        marker: false,
      });
      this.seq = (this.seq + 1) & 0xffff;
      this.timestamp = (this.timestamp + SAMPLES) >>> 0;
      try {
        this.track.writeRtp(new RtpPacket(header, encode(this.codec, pcm8k.subarray(off, off + FRAME_BYTES))));
      } catch (err) {
        for (const cb of this.errorCbs) cb(err as Error);
        return;
      }
    }
  }

  async playOnce(pcm8k: Buffer): Promise<void> {
    // Al ritmo real: el navegador no admite ráfagas sin cortar.
    for (let off = 0; off + FRAME_BYTES <= pcm8k.length; off += FRAME_BYTES) {
      this.play(pcm8k.subarray(off, off + FRAME_BYTES));
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private onRtp(rtp: RtpPacket): void {
    if (!this.inCall) return; // fuera de llamada no sale nada del micro hacia la línea
    const codec = PT_CODEC[rtp.header.payloadType];
    if (!codec) return; // p. ej. comfort noise o DTMF: no es voz
    const pcm = decode(codec, rtp.payload);
    this.pending = this.pending.length ? Buffer.concat([this.pending, pcm]) : pcm;
    // El navegador suele mandar paquetes de 20 ms, pero el ptime puede variar: se reparte en bloques de 20 ms.
    while (this.pending.length >= FRAME_BYTES) {
      const frame = this.pending.subarray(0, FRAME_BYTES);
      for (const cb of this.frameCbs) cb(frame);
      this.pending = this.pending.subarray(FRAME_BYTES);
    }
    // Un búfer que no se vacía es un error de ritmo; se corta para no acumular retardo.
    if (this.pending.length > FRAME_BYTES * 10) this.pending = Buffer.alloc(0);
  }

  private async closePeer(): Promise<void> {
    const pc = this.pc;
    this.pc = undefined;
    this.track = undefined;
    if (pc) await pc.close().catch(() => {});
  }
}

async function waitGathering(pc: RTCPeerConnection, ms = 5000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const sub = pc.iceGatheringStateChange.subscribe((state) => {
      if (state === 'complete') {
        clearTimeout(timer);
        sub.unSubscribe();
        resolve();
      }
    });
  });
}
