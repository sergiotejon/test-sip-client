// Descarga un modelo de whisper.cpp desde Hugging Face. Sin dependencias.
// Uso: npm run whisper:model [-- <modelo>] [-- --vad]
//   modelo: turbo (por defecto), large-v3, small, medium o vad (Silero VAD)
// Destino: $WHISPER_DIR o ~/.local/share/whisper

import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MODELS: Record<string, { file: string; url: string; bytes: number }> = {
  turbo: {
    file: 'ggml-large-v3-turbo-q5_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
    bytes: 574_041_195,
  },
  'large-v3': {
    file: 'ggml-large-v3-q5_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-q5_0.bin',
    bytes: 1_081_140_203,
  },
  small: {
    file: 'ggml-small.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    bytes: 487_601_967,
  },
  medium: {
    file: 'ggml-medium.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
    bytes: 1_533_763_059,
  },
  vad: {
    file: 'ggml-silero-v5.1.2.bin',
    url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
    bytes: 885_098,
  },
};

const name = process.argv[2] ?? 'turbo';
const model = MODELS[name];
if (!model) {
  console.error(`Modelo desconocido: ${name}. Opciones: ${Object.keys(MODELS).join(', ')}`);
  process.exit(1);
}

const dir = process.env.WHISPER_DIR || path.join(os.homedir(), '.local/share/whisper');
const dest = path.join(dir, model.file);
const envVar = name === 'vad' ? 'WHISPER_VAD_MODEL' : 'WHISPER_MODEL';

if (existsSync(dest) && statSync(dest).size === model.bytes) {
  console.log(`Ya está descargado: ${dest}\n\nAñade a .env:\n${envVar}=${dest}`);
  process.exit(0);
}

mkdirSync(dir, { recursive: true });
const part = `${dest}.part`;
const res = await fetch(model.url);
if (!res.ok || !res.body) {
  console.error(`Error ${res.status} al descargar ${model.url}`);
  process.exit(1);
}
let done = 0;
let lastPrint = 0;
const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
body.on('data', (chunk: Buffer) => {
  done += chunk.length;
  if (Date.now() - lastPrint > 1000 && process.stdout.isTTY) {
    lastPrint = Date.now();
    process.stdout.write(`\r${model.file}: ${((done / model.bytes) * 100).toFixed(0)} % (${(done / 1e6).toFixed(0)} MB)`);
  }
});
await pipeline(body, createWriteStream(part));
if (statSync(part).size !== model.bytes) {
  console.error(`\nTamaño inesperado (${statSync(part).size} bytes): descarga incompleta, vuelve a intentarlo.`);
  process.exit(1);
}
renameSync(part, dest);
console.log(`\nDescargado: ${dest}\n\nAñade a .env:\n${envVar}=${dest}`);
