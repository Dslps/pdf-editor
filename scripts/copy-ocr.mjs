// Кладёт движок OCR (tesseract.js) в public/ocr, чтобы он грузился локально, без сети.
// Запускается автоматически перед dev/build и после npm install.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'public', 'ocr');
fs.mkdirSync(out, { recursive: true });
const files = [
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  // режим OEM 1 (LSTM): нужны только lstm-сборки ядра; какая подойдёт — выберет сам tesseract.js
  ['node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js'],
];
for (const [from, to] of files) {
  const src = path.join(root, from), dst = path.join(out, to);
  if (!fs.existsSync(src)) { console.error(`copy-ocr: нет ${from} — выполните npm install`); process.exitCode = 1; continue; }
  if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) continue;
  fs.copyFileSync(src, dst);
}
