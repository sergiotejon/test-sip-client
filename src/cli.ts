// Softphone de terminal. Uso: npm start

import readline from 'node:readline';
import { loadConfig } from './config.ts';
import { Phone } from './phone.ts';
import { transcribeRecording } from './record/transcribe.ts';
import { listDevices } from './media/aec.ts';

const cfg = await loadConfig();
const phone = new Phone(cfg);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '📞 > ' });

function log(msg: string): void {
  const time = new Date().toLocaleTimeString('es-ES');
  readline.clearLine(process.stdout, 0);
  readline.cursorTo(process.stdout, 0);
  console.log(`[${time}] ${msg}`);
  rl.prompt(true);
}

// Todo lo que viene de la red se limpia de caracteres de control antes de pintarlo.
const clean = (text: string, keepNewlines = false) =>
  text.replace(keepNewlines ? /[\x00-\x09\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g, '');
const peerName = (uri: string) => clean(uri.replace(/^sip:/, '').replace(/@.*$/, ''));
const duration = (from?: Date) => (from ? `${Math.round((Date.now() - from.getTime()) / 1000)} s` : '');

let lastRegistered = false;
phone.on('registered', (expires) => {
  if (!lastRegistered) log(`✅ Registrado como ${cfg.user}@${cfg.domain} (renovación cada ${expires} s)`);
  lastRegistered = true;
});
phone.on('register-failed', (reason) => {
  lastRegistered = false;
  log(`❌ Registro fallido: ${clean(reason)}. Reintento en 30 s`);
});
phone.on('incoming', (call) => log(`🔔 Llamada entrante de ${peerName(call.peer)}  →  "contestar" o "rechazar"`));
phone.on('progress', (_call, status, reason) => log(`… ${status} ${clean(reason)}`));
phone.on('answered', (call) => log(`🟢 En llamada con ${peerName(call.peer)}`));
phone.on('media', (_call, m) => log(`🔊 Audio ${m.codec} con ${clean(m.address)}:${m.port}`));
phone.on('ended', (call, reason) => {
  const s = phone.stats;
  log(`🔴 Fin de la llamada (${clean(reason)}) ${duration(call.answeredAt)}  [RTP enviados ${s.sent}, recibidos ${s.received} · jitter ${s.jitterMs} ms, perdidos ${s.lost}, desordenados ${s.reordered}, mayor espera ${s.maxGapMs} ms · cortes de audio ${s.underruns} (${s.underrunMs} ms; ${s.startUnderruns} al empezar) · micro descartado ${s.dropped}]`);
});
phone.on('trace', (dir, text) => {
  if (cfg.trace) log(`${dir === 'in' ? '<<<' : '>>>'}\n${clean(text, true).trimEnd()}\n`);
});
phone.on('error', (err) => log(`⚠️  ${err.message}`));
phone.on('recording', (on) =>
  log(
    on
      ? `⏺️  Grabación activada${phone.ua.call?.state === 'active' ? '' : ' para la próxima llamada'}. Avisa a la otra persona de que se graba.`
      : '⏹️  Grabación desactivada',
  ),
);
phone.on('recorded', (info) => {
  log(`💾 Grabación guardada en ${info.dir}`);
  void transcribe(info.dir);
});

async function transcribe(dir: string): Promise<void> {
  const { model } = cfg.whisper;
  if (!model) {
    log('ℹ️  Sin WHISPER_MODEL no se transcribe. Configúralo en .env y usa "transcribir <carpeta>".');
    return;
  }
  log('📝 Transcribiendo con Whisper…');
  const t0 = Date.now();
  try {
    const { file, text } = await transcribeRecording(dir, { ...cfg.whisper, model });
    log(`📝 Transcripción (${Math.round((Date.now() - t0) / 1000)} s) en ${file}\n${text || '(sin voz detectada)'}`);
  } catch (err) {
    log(`⚠️  Transcripción fallida: ${(err as Error).message}`);
  }
}

const HELP = `Comandos:
  llamar <número>   (o: call, c)  llama, p. ej. "llamar 600123456"
  contestar         (o: answer, a)
  rechazar          (o: reject, r)
  colgar            (o: hangup, h)  cuelga o cancela
  dtmf <dígitos>    (o: d)          envía tonos, p. ej. "dtmf 1#"
  estado            (o: status, s)
  dispositivos      lista micrófonos y altavoces (para AUDIO_SOURCE / AUDIO_SINK)
  grabar            activa o desactiva la grabación de esta llamada (o la próxima)
  transcribir <dir> transcribe una grabación ya guardada
  traza             activa o desactiva la traza SIP
  salir             (o: quit, q)`;

async function shutdown(): Promise<void> {
  log('Dándome de baja…');
  await phone.stop();
  rl.close();
  process.exit(0);
}

rl.on('line', async (line) => {
  const [cmd = '', ...rest] = line.trim().split(/\s+/);
  const arg = rest.join('');
  try {
    switch (cmd.toLowerCase()) {
      case '':
        break;
      case 'llamar': case 'call': case 'c':
        if (!arg) throw new Error('Falta el número');
        phone.dial(arg);
        log(`📲 Llamando a ${arg}…`);
        break;
      case 'contestar': case 'answer': case 'a':
        phone.answer();
        break;
      case 'rechazar': case 'reject': case 'r':
        phone.reject();
        break;
      case 'colgar': case 'hangup': case 'h':
        phone.hangup();
        break;
      case 'dtmf': case 'd':
        await phone.dtmf(arg);
        log(`🔢 Enviado ${arg}`);
        break;
      case 'estado': case 'status': case 's': {
        const call = phone.ua.call;
        const s = phone.stats;
        log(
          `Registro: ${phone.ua.registered ? 'sí' : 'no'} · grabación ${phone.recording ? 'activada' : 'no'} · IP local ${cfg.localIp}:${cfg.sipPort} · proxy ${cfg.proxyHost}:${cfg.proxyPort}\n` +
            (call
              ? `Llamada ${call.direction === 'in' ? 'entrante' : 'saliente'} con ${peerName(call.peer)}: ${call.state} ${duration(call.answeredAt)} · ${s.codec} · RTP ${s.sent}↑ ${s.received}↓ · jitter ${s.jitterMs} ms · perdidos ${s.lost} · mayor espera ${s.maxGapMs} ms · cortes de audio ${s.underruns} (${s.startUnderruns} al empezar) · micro descartado ${s.dropped}`
              : 'Sin llamada'),
        );
        break;
      }
      case 'dispositivos': case 'devices': {
        const { sources, sinks } = await listDevices();
        const fmt = (d: { name: string; description: string }) => `  ${d.description}\n    ${d.name}`;
        log(`Micrófonos (AUDIO_SOURCE):\n${sources.map(fmt).join('\n')}\nAltavoces (AUDIO_SINK):\n${sinks.map(fmt).join('\n')}`);
        break;
      }
      case 'grabar': case 'record':
        phone.setRecording(!phone.recording);
        break;
      case 'transcribir': case 'transcribe':
        if (!arg) throw new Error('Falta la carpeta de la grabación');
        void transcribe(rest.join(' '));
        break;
      case 'traza':
        cfg.trace = !cfg.trace;
        log(`Traza SIP ${cfg.trace ? 'activada' : 'desactivada'}`);
        break;
      case 'salir': case 'quit': case 'q':
        await shutdown();
        break;
      case 'ayuda': case 'help': case '?':
        log(HELP);
        break;
      default:
        log(`Comando desconocido: ${cmd}. Escribe "ayuda".`);
    }
  } catch (err) {
    log(`⚠️  ${(err as Error).message}`);
  }
});

rl.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

log(`Arrancando: ${cfg.user}@${cfg.domain} vía ${cfg.proxyHost}:${cfg.proxyPort}, IP local ${cfg.localIp}`);
try {
  const aecOn = await phone.start();
  log(
    `🎙️  Micro: ${phone.devices.source ?? 'el del sistema (puede cambiar solo)'} · altavoz: ${phone.devices.sink ?? 'el del sistema (puede cambiar solo)'}` +
      (aecOn ? ' · cancelación de eco activada' : ''),
  );
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  if (e.code === 'EADDRINUSE') {
    log(`❌ Puerto ocupado (SIP ${cfg.sipPort} o RTP ${cfg.rtpPort}): ¿hay otra instancia en marcha? Ciérrala o cambia SIP_PORT/RTP_PORT.`);
  } else {
    log(`❌ No se pudo arrancar: ${e.message}`);
  }
  process.exit(1);
}
log(HELP);
rl.prompt();
