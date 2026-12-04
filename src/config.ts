// Configuración desde variables de entorno (ver .env.example).

import dgram from 'node:dgram';
import os from 'node:os';
import type { AudioBackend } from './media/audio.ts';
import type { UaConfig } from './sip/ua.ts';

export interface AppConfig extends UaConfig {
  audioBackend: AudioBackend;
  trace: boolean;
  recordingsDir: string;
  audioSource: string | undefined;
  audioSink: string | undefined;
  /** Cancelación de eco de PipeWire (solo con AUDIO_BACKEND=pw). */
  aec: boolean;
  /** Sin modelo no se transcribe: solo se graba. */
  whisper: {
    cmd: string;
    model: string | undefined;
    language: string;
    threads: number;
    prompt: string | undefined;
    vadModel: string | undefined;
  };
}

function hostPort(value: string, defaultPort: number): { host: string; port: number } {
  const m = /^([^:]+)(?::(\d+))?$/.exec(value.trim());
  if (!m) throw new Error(`Dirección no válida: ${value}`);
  return { host: m[1]!, port: m[2] ? Number(m[2]) : defaultPort };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Falta ${name}. Copia .env.example a .env y rellénalo con los datos de tu cuenta SIP.`);
  return value;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} debe ser un entero positivo`);
  return n;
}

/** IP local que usa el sistema para llegar al proxy (la que va en Contact y SDP sin NAT). */
export function detectLocalIp(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.connect(port, host, () => {
      const { address } = s.address();
      s.close();
      resolve(address);
    });
  });
}

export async function loadConfig(env = process.env): Promise<AppConfig> {
  const user = required(env, 'SIP_USER');
  const domain = required(env, 'SIP_DOMAIN');
  // Sin SIP_PROXY, las peticiones van al propio dominio (registro A, puerto 5060).
  const proxy = hostPort(env.SIP_PROXY?.trim() || domain, 5060);
  const backend = (env.AUDIO_BACKEND ?? 'pw') as AudioBackend;
  if (backend !== 'pw' && backend !== 'alsa') throw new Error('AUDIO_BACKEND debe ser pw o alsa');
  const nat = (env.SIP_NAT ?? 'off').trim();
  if (nat !== 'off' && nat !== 'auto') throw new Error('SIP_NAT debe ser off o auto');
  return {
    user,
    authUser: env.SIP_AUTH_USER?.trim() || user,
    password: env.SIP_PASSWORD || undefined,
    domain,
    proxyHost: proxy.host,
    proxyPort: proxy.port,
    localIp: env.SIP_LOCAL_IP?.trim() || (await detectLocalIp(proxy.host, proxy.port)),
    sipPort: int(env, 'SIP_PORT', 5062),
    rtpPort: int(env, 'RTP_PORT', 40000),
    registerExpires: int(env, 'SIP_EXPIRES', 600),
    nat,
    keepaliveSeconds: int(env, 'SIP_KEEPALIVE', nat === 'auto' ? 25 : 0),
    userAgent: 'test-sip-client/0.1',
    audioBackend: backend,
    trace: env.SIP_TRACE === '1',
    recordingsDir: env.RECORDINGS_DIR?.trim() || 'recordings',
    audioSource: env.AUDIO_SOURCE?.trim() || undefined,
    audioSink: env.AUDIO_SINK?.trim() || undefined,
    aec: backend === 'pw' && (env.AUDIO_AEC?.trim() || 'on') !== 'off',
    whisper: {
      cmd: env.WHISPER_CMD?.trim() || 'whisper-cli',
      model: env.WHISPER_MODEL?.trim() || undefined,
      language: env.WHISPER_LANG?.trim() || 'es',
      threads: int(env, 'WHISPER_THREADS', Math.max(1, os.availableParallelism())),
      prompt: env.WHISPER_PROMPT?.trim() || undefined,
      vadModel: env.WHISPER_VAD_MODEL?.trim() || undefined,
    },
  };
}
