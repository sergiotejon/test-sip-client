// Cancelación de eco con el módulo echo-cancel de PipeWire (WebRTC AEC, con control de ganancia
// y supresión de ruido). Se carga al arrancar y se descarga al salir; crea un micro y un altavoz
// virtuales: lo que suena por ese altavoz se resta de lo que capta ese micro.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const AEC_SOURCE = 'sipclient_aec_source';
export const AEC_SINK = 'sipclient_aec_sink';

export interface AudioDeviceInfo {
  name: string;
  description: string;
}

/** Micrófonos y altavoces de PipeWire/PulseAudio (sin los monitores). */
export async function listDevices(): Promise<{ sources: AudioDeviceInfo[]; sinks: AudioDeviceInfo[] }> {
  const list = async (kind: 'sources' | 'sinks') => {
    const { stdout } = await run('pactl', ['--format=json', 'list', kind]);
    return (JSON.parse(stdout) as { name: string; description?: string | null }[])
      .filter((d) => !d.name.endsWith('.monitor'))
      .map((d) => ({ name: d.name, description: d.description ?? d.name }));
  };
  return { sources: await list('sources'), sinks: await list('sinks') };
}

/**
 * Busca el dispositivo configurado: por nombre exacto o por un trozo del nombre o la descripción
 * («JBL», «Camera»), sin distinguir mayúsculas. Falla si no está o si hay más de uno.
 */
export function resolveDevice(wanted: string, devices: AudioDeviceInfo[], kind: string): AudioDeviceInfo {
  const exact = devices.find((d) => d.name === wanted);
  if (exact) return exact;
  const w = wanted.toLowerCase();
  const matches = devices.filter((d) => d.name.toLowerCase().includes(w) || d.description.toLowerCase().includes(w));
  if (matches.length === 1) return matches[0]!;
  const list = devices.map((d) => `  ${d.description} (${d.name})`).join('\n');
  throw new Error(
    matches.length === 0
      ? `No encuentro el ${kind} «${wanted}». Disponibles:\n${list}`
      : `«${wanted}» coincide con varios ${kind}s: ${matches.map((d) => d.description).join(', ')}. Usa un nombre más concreto.`,
  );
}

async function findModule(): Promise<string | undefined> {
  const { stdout } = await run('pactl', ['list', 'short', 'modules']);
  return stdout
    .split('\n')
    .find((l) => l.includes('module-echo-cancel') && l.includes(AEC_SOURCE))
    ?.split('\t')[0];
}

export class EchoCanceller {
  private moduleId: string | undefined;

  /** Carga el módulo. `source`/`sink` son el micro y el altavoz reales (por defecto, los del sistema). */
  async start(source?: string, sink?: string): Promise<void> {
    for (const name of [source, sink]) {
      if (name && !/^[\w.:-]+$/.test(name)) throw new Error(`Nombre de dispositivo no válido: ${name}`);
    }
    const stale = await findModule(); // de una ejecución anterior que no se cerró bien
    if (stale) await run('pactl', ['unload-module', stale]);
    const args = [
      'load-module',
      'module-echo-cancel',
      'aec_method=webrtc',
      `source_name=${AEC_SOURCE}`,
      `sink_name=${AEC_SINK}`,
      'aec_args="webrtc.gain_control=true webrtc.noise_suppression=true webrtc.high_pass_filter=true"',
    ];
    if (source) args.push(`source_master=${source}`);
    if (sink) args.push(`sink_master=${sink}`);
    const { stdout } = await run('pactl', args);
    this.moduleId = stdout.trim();
  }

  async stop(): Promise<void> {
    if (!this.moduleId) return;
    const id = this.moduleId;
    this.moduleId = undefined;
    await run('pactl', ['unload-module', id]).catch(() => {});
  }
}
