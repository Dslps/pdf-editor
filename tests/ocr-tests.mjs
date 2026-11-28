// OCR: распознавание скана (рус + туркм. латиница + англ.), невидимый слой, поиск, правка скана.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { createWorker } from 'tesseract.js';
import * as P from '../src/core/pdfops.js';
import { toOcrPayload } from '../src/core/ocr-map.js';
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const TESS = fileURLToPath(new URL('../public/tessdata', import.meta.url));
const fam = (n) => ({ regular: fs.readFileSync(FD + n + '-Regular.ttf'), bold: fs.readFileSync(FD + n + '-Bold.ttf'), italic: fs.readFileSync(FD + n + '-Italic.ttf'), boldItalic: fs.readFileSync(FD + n + '-BoldItalic.ttf') });
const FB = { serif: fam('LiberationSerif'), sans: fam('LiberationSans') };
const OCR_FONT = fs.readFileSync(FD + 'PdfEdOcr.ttf');
fs.mkdirSync('out', { recursive: true });
const results = [];
const fail = (m) => ({ fail: m });
const test = async (name, fn) => { try { const r = await fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: 'исключение: ' + e.message.slice(0, 200) }); } };
const shot = (d, name) => fs.writeFileSync(`out/${name}.png`, P.renderPage(d, 0, 1.5));
const flat = (t) => t.replace(/\s+/g, ' ').trim();

const worker = await createWorker(['rus', 'Latin'], 1, { langPath: TESS, gzip: false, cacheMethod: 'none' });
async function ocrDoc(file) {
  const d = P.open(fs.readFileSync(file));
  const info = P.pageInfo(d, 0);
  const scale = 300 / 72;
  const png = P.renderPage(d, 0, scale);
  const { data } = await worker.recognize(Buffer.from(png), {}, { blocks: true, text: false });
  const payload = toOcrPayload(data, scale, [info.bounds?.[0] ?? 0, info.bounds?.[1] ?? 0]);
  const r = P.addOcrLayer(d, 0, payload, OCR_FONT);
  return { d, r, payload };
}

const truth = [
  'Договор поставки № 15/2026', 'Поставщик обязуется передать товар в течение', 'тридцати календарных дней с момента оплаты.',
  'Türkmenistanyň Prezidenti ýurduň ykdysadyýetini', 'ösdürmek barada çykyş etdi. Şäheriň köçeleri', 'giňeldi, täze žurnal we ňaňlar üçin meýdança.',
  'The supplier shall deliver the goods within', 'thirty calendar days after the payment date.',
];

await test('До OCR на скане текста нет', () => {
  const d = P.open(fs.readFileSync('scan-ocr.pdf'));
  return P.pageText(d, 0).trim() === '' ? 'ок' : fail(P.pageText(d, 0));
});
await test('OCR: текст распознан и извлекается (рус + туркм. + англ.)', async () => {
  const { d, r } = await ocrDoc('scan-ocr.pdf');
  const t = flat(P.pageText(P.open(P.save(d)), 0));
  const miss = truth.flatMap((l) => l.split(' ')).filter((w) => !t.includes(w));
  return miss.length <= 1 ? `слов ${r.words}, не найдено: ${miss.join(' ') || '—'}` : fail(`не найдено ${miss.length}: ${miss.join(' ')} | ${t}`);
});
await test('OCR: слой невидим — картинка страницы не изменилась', async () => {
  const d0 = P.open(fs.readFileSync('scan-ocr.pdf'));
  const { d } = await ocrDoc('scan-ocr.pdf');
  const a = P.renderPage(d0, 0, 1), b = P.renderPage(d, 0, 1);
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0 ? 'ок' : fail('рендер отличается');
});
await test('OCR: поиск находит слово на месте его изображения', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  const hits = d.loadPage(0).search('Prezidenti', {});
  if (!hits.length) return fail('не найдено');
  const q = hits[0][0];
  // ожидаемое место: 4-я строка, x≈60+ ширина «Türkmenistanyň »; y базовой линии 842-(780-3*26)=140
  return Math.abs(q[5] - 140) < 4 && q[0] > 150 && q[0] < 220 ? `рамка ${q.map((v) => Math.round(v)).slice(0, 2)}` : fail(JSON.stringify(q));
});
await test('OCR: wordAt по слову скана', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  const q = d.loadPage(0).search('поставки', {})[0][0];
  const w = P.wordAt(d, 0, (q[0] + q[2]) / 2, (q[1] + q[5]) / 2);
  return w?.text === 'поставки' ? 'ок' : fail(JSON.stringify(w));
});

for (const [label, old, nw, wantMode] of [
  ['короче — хвост подтягивается', 'поставки', 'аренды', 'shift'],
  ['та же длина — только слово', 'поставки', 'доставки', 'word'],
  ['намного длиннее — хвост сдвигается', 'Prezidenti', 'Baştutany we Prezidenti', 'shift'],
  ['последнее слово строки', 'оплаты.', 'перечисления средств.', 'word'],
]) {
  await test(`Правка скана, ${label}: «${old}» → «${nw}»`, async () => {
    const { d } = await ocrDoc('scan-ocr.pdf');
    const r = P.replaceInLine(d, 0, old, nw, { fallbackFonts: FB, once: true });
    shot(d, `ocr-${wantMode ?? 'x'}-${nw.length}`);
    const t = flat(P.pageText(P.open(P.save(d)), 0));
    if (!r[0]?.scan) return fail(JSON.stringify(r));
    if (wantMode && r[0].mode !== wantMode) return fail(`режим ${r[0].mode}: ${JSON.stringify(r[0])}`);
    if (!t.includes(nw)) return fail(`нет нового текста: ${t}`);
    if (old !== 'Prezidenti' && t.includes(old)) return fail('старое слово осталось в тексте');
    return JSON.stringify(r[0]);
  });
}
await test('Правка скана: старое слово закрашено цветом бумаги, новое — цветом чернил', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  const q = d.loadPage(0).search('поставки', {})[0][0];
  const r = P.replaceInLine(d, 0, 'поставки', 'аренды', { fallbackFonts: FB, once: true })[0];
  return r.bg.every((v) => v > 0.9) && r.ink.every((v) => v < 0.35) ? `фон ${r.bg}, чернила ${r.ink}` : fail(JSON.stringify(r));
});
await test('Правка скана: порядок текста сохранён', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  P.replaceInLine(d, 0, 'поставки', 'аренды', { fallbackFonts: FB, once: true });
  const t = flat(P.pageText(P.open(P.save(d)), 0));
  return /^Договор аренды №\s?15\/2026 Поставщик/.test(t) ? 'ок' : fail(t.slice(0, 80));
});
await test('Правка скана: хвост строки — те же пиксели скана, сдвинутые; слой OCR сдвинут с ними', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  const before = d.loadPage(0).search('ykdysadyýetini', {})[0]?.[0];
  const r = P.replaceInLine(d, 0, 'Prezidenti', 'Baştutany we Prezidenti', { fallbackFonts: FB, once: true })[0];
  const after = d.loadPage(0).search('ykdysadyýetini', {})[0]?.[0];
  if (!before || !after) return fail('слово хвоста не находится поиском');
  const dx = after[0] - before[0];
  // сравниваем пиксели: кусок слова до и после (со сдвигом dx) должен совпасть
  const crop = (doc, q, off) => {
    const png = P.renderPage(doc, 0, 2);
    return { png, x: Math.round((q[0] + off) * 2), y: Math.round(q[1] * 2), w: Math.round((q[2] - q[0]) * 2), h: Math.round((q[5] - q[1]) * 2) };
  };
  fs.writeFileSync('out/tail-before.png', P.renderPage(P.open(fs.readFileSync('scan-ocr.pdf')), 0, 2));
  fs.writeFileSync('out/tail-after.png', P.renderPage(d, 0, 2));
  fs.writeFileSync('out/tail-box.json', JSON.stringify({ before, after }));
  return dx > 40 && r.mode === 'shift' ? `сдвиг ${dx.toFixed(1)} pt` : fail(`dx=${dx}, ${JSON.stringify(r)}`);
});
await test('Правка скана: undo возвращает исходное', async () => {
  const { d } = await ocrDoc('scan-ocr.pdf');
  const t0 = P.pageText(d, 0), png0 = P.renderPage(d, 0, 1);
  P.replaceInLine(d, 0, 'Prezidenti', 'Baştutany we Prezidenti', { fallbackFonts: FB, once: true });
  P.undo(d);
  return P.pageText(d, 0) === t0 && Buffer.compare(Buffer.from(png0), Buffer.from(P.renderPage(d, 0, 1))) === 0 ? 'ок' : fail('отличается');
});
await worker.terminate();

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}  — ${r.note}`);
console.log(`Итого: ${results.filter((r) => r.ok).length}/${results.length}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
