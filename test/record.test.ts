import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CallRecorder, upsample2x } from '../src/record/recorder.ts';
import { formatTranscript, parseWhisperJson } from '../src/record/transcribe.ts';

test('upsample2x duplica muestras interpolando', () => {
  const pcm = Buffer.alloc(4);
  pcm.writeInt16LE(0, 0);
  pcm.writeInt16LE(100, 2);
  const out = upsample2x(pcm);
  assert.deepEqual([0, 1, 2, 3].map((i) => out.readInt16LE(i * 2)), [0, 50, 100, 100]);
});

test('CallRecorder escribe dos WAV válidos y limpia el nombre del interlocutor', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  try {
    const rec = new CallRecorder(base, 'sip:../../etc/passwd@evil', 'in');
    rec.local.write(Buffer.alloc(320));
    rec.remote.write(Buffer.alloc(320));
    const info = rec.close();
    assert.equal(path.dirname(info.dir), base);
    assert.doesNotMatch(path.basename(info.dir), /[/.]/);
    assert.deepEqual(readdirSync(info.dir).sort(), ['local.wav', 'meta.json', 'remote.wav']);
    const wav = readFileSync(path.join(info.dir, 'local.wav'));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('parseWhisperJson y formatTranscript intercalan por tiempo y quitan marcas', () => {
  const local = parseWhisperJson(
    JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1500 }, text: ' Hola, ¿qué tal?' }, { offsets: { from: 9000, to: 9500 }, text: ' [BLANK_AUDIO]' }] }),
    'local',
  );
  const remote = parseWhisperJson(JSON.stringify({ transcription: [{ offsets: { from: 2000, to: 4000 }, text: ' Muy bien.' }] }), 'remote');
  assert.equal(formatTranscript([...remote, ...local]), '[00:00] Tú: Hola, ¿qué tal?\n[00:02] Interlocutor: Muy bien.');
});

test('whisperArgs pasa varios ficheros y añade prompt y VAD solo si se configuran', async () => {
  const { whisperArgs } = await import('../src/record/transcribe.ts');
  const base = { cmd: 'whisper-cli', model: 'm.bin', language: 'es', threads: 2 };
  const plain = whisperArgs(base, ['a.wav', 'b.wav']);
  assert.ok(!plain.includes('--prompt') && !plain.includes('--vad') && !plain.includes('-of'));
  assert.deepEqual(plain.slice(-4), ['-f', 'a.wav', '-f', 'b.wav']);
  const full = whisperArgs({ ...base, prompt: 'Hola', vadModel: 'v.bin' }, ['a.wav']);
  assert.deepEqual(full.slice(full.indexOf('--prompt'), full.indexOf('--prompt') + 2), ['--prompt', 'Hola']);
  assert.ok(full.includes('--vad') && full.includes('v.bin'));
});

test('CallRecorder no sobrescribe y no escribe más audio que tiempo real', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  try {
    const a = new CallRecorder(base, 'sip:100@example.com', 'out');
    const b = new CallRecorder(base, 'sip:100@example.com', 'out');
    assert.notEqual(a.dir, b.dir);
    for (let i = 0; i < 500; i++) a.remote.write(Buffer.alloc(320, 1)); // 10 s de audio en un instante
    a.local.write(Buffer.alloc(320));
    const info = a.close();
    b.close();
    const wav = readFileSync(path.join(info.dir, 'remote.wav'));
    assert.ok((wav.length - 44) / 2 <= 16000 * 1.1, `escribió ${(wav.length - 44) / 32000} s`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('isNoise descarta alucinaciones típicas y muletillas sueltas', async () => {
  const { isNoise } = await import('../src/record/transcribe.ts');
  for (const t of ['Gracias.', '¡Gracias!', 'Aplausos', '[BLANK_AUDIO]', '(música)', 'É...', 'Eh', 'Subtítulos realizados por la comunidad de Amara.org'])
    assert.equal(isNoise(t), true, t);
  for (const t of ['Sí.', 'Vale, te llamo luego.', 'El tiempo.']) assert.equal(isNoise(t), false, t);
});
