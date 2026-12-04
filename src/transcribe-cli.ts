// Transcribe una grabación ya guardada. Uso: npm run transcribe -- recordings/<carpeta>

import { loadConfig } from './config.ts';
import { transcribeRecording } from './record/transcribe.ts';

const dir = process.argv[2];
if (!dir) {
  console.error('Uso: npm run transcribe -- <carpeta de la grabación>');
  process.exit(1);
}
const { whisper } = await loadConfig();
if (!whisper.model) {
  console.error('Falta WHISPER_MODEL (ruta al modelo ggml de whisper.cpp)');
  process.exit(1);
}
const { file, text } = await transcribeRecording(dir, { ...whisper, model: whisper.model });
console.log(text || '(sin voz detectada)');
console.error(`\nGuardada en ${file}`);
