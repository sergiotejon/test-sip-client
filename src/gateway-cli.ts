// Pasarela WebRTC ↔ SIP para probar llamadas desde el navegador. Uso: npm run gateway
// Usa la misma cuenta SIP que el CLI (.env); el audio va al navegador en vez de al micro del equipo.

import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.ts';
import { Phone } from './phone.ts';
import { WebRtcAudio } from './media/webrtc-audio.ts';
import { createGateway } from './gateway/server.ts';
import { transcribeRecording } from './record/transcribe.ts';

const cfg = await loadConfig();
const host = process.env.GATEWAY_HOST?.trim() || '127.0.0.1';
const port = Number(process.env.GATEWAY_PORT?.trim() || 8089);
if (host !== '127.0.0.1' && host !== 'localhost') {
  // El navegador solo da el micro en un contexto seguro, y la página no tiene TLS: solo local.
  throw new Error('GATEWAY_HOST solo admite 127.0.0.1 o localhost');
}

const turnUrls = (process.env.TURN_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
const iceServers = turnUrls.length
  ? [{ urls: turnUrls, username: process.env.TURN_USERNAME?.trim(), credential: process.env.TURN_CREDENTIAL?.trim() }]
  : [];
const iceTransportPolicy = process.env.TURN_RELAY_ONLY === '1' && turnUrls.length ? 'relay' : 'all';

const audio = new WebRtcAudio({ iceServers, iceTransportPolicy });
const phone = new Phone(cfg, audio);
const token = randomBytes(24).toString('base64url');
const server = createGateway({ phone, audio, token, port, iceServers, iceTransportPolicy });

const log = (msg: string) => console.log(`[${new Date().toLocaleTimeString('es-ES')}] ${msg}`);
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, '');
phone.on('registered', () => log(`✅ Registrada como ${cfg.user}@${cfg.domain}`));
phone.on('register-failed', (reason) => log(`❌ Registro fallido: ${clean(reason)}`));
phone.on('answered', () => log('🟢 En llamada'));
phone.on('ended', (_call, reason) => {
  const s = phone.stats;
  log(`🔴 Fin (${clean(reason)}) [RTP enviados ${s.sent}, recibidos ${s.received} · jitter ${s.jitterMs} ms, perdidos ${s.lost} · cortes ${s.underruns} (${s.underrunMs} ms) · micro descartado ${s.dropped}]`);
});
phone.on('error', (err) => log(`⚠️  ${err.message}`));
audio.onPeerState((state) => log(`🌐 Audio del navegador: ${state}`));
phone.on('recorded', async (info) => {
  log(`💾 Grabación en ${info.dir}`);
  const { model } = cfg.whisper;
  if (!model) return;
  try {
    const { file } = await transcribeRecording(info.dir, { ...cfg.whisper, model });
    log(`📝 Transcripción en ${file}`);
  } catch (err) {
    log(`⚠️  Transcripción fallida: ${(err as Error).message}`);
  }
});

await phone.start();
server.listen(port, host, () => {
  log(`Abre en este equipo: http://localhost:${port}/#t=${token}`);
  log(`TURN: ${turnUrls.length ? `${turnUrls.join(', ')} (${iceTransportPolicy})` : 'ninguno (solo LAN)'}`);
});

const shutdown = async () => {
  log('Dándome de baja…');
  server.close();
  await phone.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
