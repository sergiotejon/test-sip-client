// WebRtcAudio de punta a punta: un segundo peer de werift hace de navegador.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, usePCMU, useOPUS } from 'werift';
import { WebRtcAudio } from '../src/media/webrtc-audio.ts';
import { decode, encode } from '../src/media/g711.ts';

/** 20 ms de un tono a 8 kHz: un patrón reconocible tras pasar por G.711. */
function tone(freq: number): Buffer {
  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * freq * i) / 8000)), i * 2);
  return pcm;
}

function rms(pcm: Buffer): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Peer que imita al navegador: contesta la oferta y manda y recibe PCMU. */
async function fakeBrowser(offer: string, codecs = [usePCMU()]) {
  const pc = new RTCPeerConnection({ codecs: { audio: codecs, video: [] }, iceUseDefaultStunServer: false });
  const mic = new MediaStreamTrack({ kind: 'audio' });
  const received: Buffer[] = [];
  pc.onTransceiverAdded.subscribe((t) => {
    t.sender.replaceTrack(mic);
    t.setDirection('sendrecv');
    t.onTrack.subscribe((track) => track.onReceiveRtp.subscribe((rtp) => received.push(decode('PCMU', rtp.payload))));
  });
  await pc.setRemoteDescription({ type: 'offer', sdp: offer });
  await pc.setLocalDescription(await pc.createAnswer());
  // Sin códec común el m-line se rechaza y no hay nada que reunir: no se espera para siempre.
  await until(() => pc.iceGatheringState === 'complete', 2000).catch(() => {});
  let seq = 1;
  const send = (pcm: Buffer) =>
    mic.writeRtp(new RtpPacket(new RtpHeader({ payloadType: 0, sequenceNumber: seq, timestamp: seq * 160, ssrc: 1234 }), encode('PCMU', pcm)));
  seq++;
  return { pc, answer: pc.localDescription!.sdp, received, send: (pcm: Buffer) => (send(pcm), seq++) };
}

test('audio en los dos sentidos con PCMU, y solo durante la llamada', async (t) => {
  const gw = new WebRtcAudio();
  const frames: Buffer[] = [];
  gw.onFrame((pcm) => frames.push(Buffer.from(pcm)));
  // Dos oyentes del estado (p. ej. la pasarela y el log): los dos reciben los avisos.
  const states: [string[], string[]] = [[], []];
  gw.onPeerState((s) => states[0].push(s));
  gw.onPeerState((s) => states[1].push(s));
  const offer = await gw.createOffer();
  assert.match(offer, /PCMU\/8000/);
  assert.doesNotMatch(offer, /opus/i);

  const browser = await fakeBrowser(offer);
  t.after(async () => {
    await gw.dispose();
    await browser.pc.close();
  });
  await gw.acceptAnswer(browser.answer);
  await until(() => gw.peerState === 'connected', 10000);
  await until(() => states[0].includes('connected') && states[1].includes('connected'));

  // Fuera de llamada, lo del micro no sale hacia la línea.
  for (let i = 0; i < 5; i++) browser.send(tone(440));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(frames.length, 0);

  gw.start();
  // navegador → línea
  const sendTimer = setInterval(() => browser.send(tone(440)), 20);
  await until(() => frames.length >= 5);
  clearInterval(sendTimer);
  assert.ok(frames.every((f) => f.length === 320));
  assert.ok(rms(frames[frames.length - 1]!) > 3000, 'el tono llega con energía');

  // línea → navegador
  const playTimer = setInterval(() => gw.play(tone(1000)), 20);
  await until(() => browser.received.length >= 5);
  clearInterval(playTimer);
  assert.ok(rms(browser.received[browser.received.length - 1]!) > 3000);

  gw.stop();
  const before = frames.length;
  for (let i = 0; i < 5; i++) browser.send(tone(440));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(frames.length, before, 'tras colgar no pasa audio');
});

test('si el navegador solo admite Opus, la sesión se rechaza', async (t) => {
  const gw = new WebRtcAudio();
  t.after(() => gw.dispose());
  const offer = await gw.createOffer();
  const browser = await fakeBrowser(offer, [useOPUS()]);
  t.after(() => browser.pc.close());
  await assert.rejects(gw.acceptAnswer(browser.answer), /G\.711/);
});
