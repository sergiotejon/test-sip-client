import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDevice } from '../src/media/aec.ts';

const devices = [
  { name: 'alsa_input.usb-Web_Camera-02.mono-fallback', description: 'Camera Mono' },
  { name: 'bluez_input.00:11:22:33:44:55', description: 'Cascos BT' },
  { name: 'alsa_input.pci-0000_00_1b.0.analog-stereo', description: 'Audio interno' },
];

test('encuentra el dispositivo por nombre exacto o por un trozo de la descripción', () => {
  assert.equal(resolveDevice('bluez_input.00:11:22:33:44:55', devices, 'micrófono').description, 'Cascos BT');
  assert.equal(resolveDevice('camera', devices, 'micrófono').name, 'alsa_input.usb-Web_Camera-02.mono-fallback');
});

test('falla si no está o si es ambiguo', () => {
  assert.throws(() => resolveDevice('jabra', devices, 'micrófono'), /No encuentro/);
  assert.throws(() => resolveDevice('alsa_input', devices, 'micrófono'), /varios/);
});
