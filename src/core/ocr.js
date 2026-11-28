// OCR в браузере: tesseract.js в отдельном воркере, все файлы — локально (public/ocr, public/tessdata).
import { createWorker } from 'tesseract.js';
import { toOcrPayload } from './ocr-map.js';

export const OCR_LANGS = ['rus', 'Latin']; // русский + латиница (туркменский, английский и др.)
let workerPromise = null;
let onProgress = null;

function getWorker() {
  if (!workerPromise) {
    const base = document.baseURI;
    workerPromise = createWorker(OCR_LANGS, 1, {
      workerPath: new URL('ocr/worker.min.js', base).href,
      corePath: new URL('ocr/', base).href,
      langPath: new URL('tessdata', base).href,
      gzip: false,
      cacheMethod: 'none', // файлы и так локальные — не копируем 90 МБ в IndexedDB
      logger: (m) => onProgress?.(m),
    }).catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

/** Распознать PNG страницы. scale — пикселей на единицу экрана, origin — левый верх страницы. */
export async function recognizePage(png, scale, origin, progress) {
  onProgress = progress;
  const w = await getWorker();
  const { data } = await w.recognize(new Blob([png], { type: 'image/png' }), {}, { blocks: true, text: false, hocr: false, tsv: false });
  onProgress = null;
  return toOcrPayload(data, scale, origin);
}

export async function terminateOcr() {
  if (!workerPromise) return;
  const w = await workerPromise.catch(() => null);
  workerPromise = null;
  await w?.terminate();
}
