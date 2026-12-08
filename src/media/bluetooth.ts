// Cascos Bluetooth: en modo A2DP (música) no hay micrófono. Si el micro elegido es Bluetooth, se
// pasa la tarjeta a manos libres (HFP) al arrancar y se deja como estaba al salir.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pactl = (args: string[]) => run('pactl', args, { env: { ...process.env, LC_ALL: 'C' } });

/** Nombre de la tarjeta de un micro Bluetooth (bluez_input.AA:BB:… → bluez_card.AA_BB_…), o undefined. */
export function bluetoothCard(source: string): string | undefined {
  const m = /^bluez_input\.([0-9A-F]{2}(?::[0-9A-F]{2}){5})$/i.exec(source);
  return m ? `bluez_card.${m[1]!.replace(/:/g, '_')}` : undefined;
}

/** Perfil manos libres preferido: mSBC (16 kHz) mejor que CVSD (8 kHz). */
export function headsetProfile(profiles: string[]): string | undefined {
  return ['headset-head-unit', 'headset-head-unit-cvsd'].find((p) => profiles.includes(p));
}

/**
 * Pone la tarjeta del micro en manos libres. Devuelve cómo deshacerlo, o undefined si no hacía falta.
 */
export async function useHandsFree(source: string): Promise<(() => Promise<void>) | undefined> {
  const card = bluetoothCard(source);
  if (!card) return undefined;
  const { stdout } = await pactl(['--format=json', 'list', 'cards']);
  const info = (JSON.parse(stdout) as { name: string; active_profile?: string; profiles?: Record<string, unknown> }[]).find(
    (c) => c.name === card,
  );
  if (!info) throw new Error(`No encuentro la tarjeta Bluetooth ${card}`);
  const previous = info.active_profile;
  if (previous?.startsWith('headset-head-unit')) return undefined;
  const profile = headsetProfile(Object.keys(info.profiles ?? {}));
  if (!profile) throw new Error(`${card} no tiene perfil manos libres`);
  await pactl(['set-card-profile', card, profile]);
  await new Promise((r) => setTimeout(r, 1500)); // el cambio de perfil tarda en asentarse
  return async () => {
    if (previous) await pactl(['set-card-profile', card, previous]).catch(() => {});
  };
}

const MAC = /^bluez_(input|output)\.([0-9A-F]{2}(?::[0-9A-F]{2}){5})$/i;

/**
 * Con cascos Bluetooth, micro y altavoz tienen que ser el mismo dispositivo: en manos libres el
 * perfil cambia los dos a la vez. Si solo se eligió uno, el otro se completa; si son distintos, error.
 */
export function pairBluetooth(source: string | undefined, sink: string | undefined): { source?: string; sink?: string } {
  const src = source ? MAC.exec(source)?.[2] : undefined;
  const snk = sink ? MAC.exec(sink)?.[2] : undefined;
  if (!src && !snk) return { source, sink };
  if (src && !sink) return { source, sink: `bluez_output.${src}` };
  if (snk && !source) return { source: `bluez_input.${snk}`, sink };
  if (src !== snk) {
    throw new Error('Con cascos Bluetooth, micro y altavoz deben ser el mismo dispositivo: pon el mismo en AUDIO_SOURCE y AUDIO_SINK, o solo uno de los dos.');
  }
  return { source, sink };
}
