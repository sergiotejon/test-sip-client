import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bluetoothCard, headsetProfile } from '../src/media/bluetooth.ts';
import { hangupTone } from '../src/media/tones.ts';

test('deduce la tarjeta Bluetooth del micro y elige el perfil manos libres', () => {
  assert.equal(bluetoothCard('bluez_input.00:11:22:AA:BB:CC'), 'bluez_card.00_11_22_AA_BB_CC');
  assert.equal(bluetoothCard('alsa_input.pci-0000_00_1b.0.analog-stereo'), undefined);
  assert.equal(headsetProfile(['a2dp-sink', 'headset-head-unit-cvsd', 'headset-head-unit']), 'headset-head-unit');
  assert.equal(headsetProfile(['a2dp-sink', 'headset-head-unit-cvsd']), 'headset-head-unit-cvsd');
  assert.equal(headsetProfile(['a2dp-sink']), undefined);
});

test('el tono de colgado dura 400 ms por pitido y alterna tono y silencio', () => {
  const tone = hangupTone(4);
  assert.equal(tone.length, 8000 * 1.6 * 2);
  const rms = (from: number, to: number) => {
    let s = 0;
    for (let i = from; i < to; i++) s += tone.readInt16LE(i * 2) ** 2;
    return Math.sqrt(s / (to - from));
  };
  assert.ok(rms(100, 1500) > 4000); // sonando
  assert.equal(rms(1700, 3100), 0); // silencio
});

test('con Bluetooth, micro y altavoz van juntos', async () => {
  const { pairBluetooth } = await import('../src/media/bluetooth.ts');
  const mac = '00:11:22:AA:BB:CC';
  assert.deepEqual(pairBluetooth(`bluez_input.${mac}`, undefined), { source: `bluez_input.${mac}`, sink: `bluez_output.${mac}` });
  assert.deepEqual(pairBluetooth(undefined, `bluez_output.${mac}`), { source: `bluez_input.${mac}`, sink: `bluez_output.${mac}` });
  assert.throws(() => pairBluetooth(`bluez_input.${mac}`, 'alsa_output.pci-0000_00_1b.0.analog-stereo'), /mismo dispositivo/);
  assert.deepEqual(pairBluetooth('alsa_input.x', 'alsa_output.y'), { source: 'alsa_input.x', sink: 'alsa_output.y' });
});
