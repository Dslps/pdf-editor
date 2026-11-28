// Сквозные сценарии новых функций: OCR кнопкой (без сети), правка скана, перетаскивание графики и
// текста (строка и абзац), правка повёрнутого текста, порядок текста после правки.
// Запуск: node e2e/e2e-new.mjs (нужен запущенный node serve.js)
import fs from 'node:fs';
import path from 'node:path';
import * as mupdf from 'mupdf';
import puppeteer from 'puppeteer-core';
import { chromePath } from './chrome.mjs';
import * as P from '../src/core/pdfops.js';

// APP_URL — проверка по сетевому адресу сервера, например APP_URL=http://192.168.1.10:8765/
const URL0 = process.env.APP_URL || 'http://127.0.0.1:8765/';
const APP_HOST = new URL(URL0).hostname;
const OUT = path.resolve('e2e/out-new');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const SCAN = path.resolve('tests/corpus/scan-ocr.pdf');
const FD = path.resolve('public/fonts') + '/';

// ---- документ с графикой, абзацем и повёрнутой строкой ----
fs.mkdirSync(path.join(OUT, 'src'), { recursive: true });
const SHAPES = path.join(OUT, 'src', 'shapes.pdf');
{
  const doc = new mupdf.PDFDocument();
  const f = new mupdf.Font('LiberationSerif', fs.readFileSync(FD + 'LiberationSerif-Regular.ttf'));
  const res = doc.newDictionary(); const fd = doc.newDictionary(); fd.put('F1', doc.addFont(f)); res.put('Font', fd);
  const hex = (s) => [...s].map((ch) => f.encodeCharacter(ch.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const rot = (deg, x, y) => { const t = deg * Math.PI / 180; return `${Math.cos(t).toFixed(6)} ${Math.sin(t).toFixed(6)} ${(-Math.sin(t)).toFixed(6)} ${Math.cos(t).toFixed(6)} ${x} ${y}`; };
  let ops = '1 0 0 rg 60 600 120 80 re f 0 0 1 RG 4 w 300 650 m 500 600 l S\n';
  ops += 'BT /F1 14 Tf\n';
  ops += `1 0 0 1 60 760 Tm <${hex('Заголовок документа')}> Tj\n`;
  ['Первая строка абзаца про поставку', 'вторая строка того же абзаца', 'и третья, последняя строка.'].forEach((t, k) => { ops += `1 0 0 1 60 ${500 - k * 18} Tm <${hex(t)}> Tj\n`; });
  ops += `${rot(30, 300, 300)} Tm <${hex('Наклонная надпись тридцать')}> Tj\n`;
  ops += `1 0 0 1 60 200 Tm <${hex('Подвал страницы')}> Tj\n`;
  ops += 'ET';
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, ops));
  fs.writeFileSync(SHAPES, doc.saveToBuffer('').asUint8Array());
}

const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${note ? '  — ' + note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({
  executablePath: chromePath(),
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
  headless: 'new',
  args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ${APP_HOST}`],
  defaultViewport: { width: 1500, height: 950 },
});
const page = await browser.newPage();
const errors = [], external = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/^(format error|warning):/.test(m.text()) && errors.push(m.text()));
page.on('request', (r) => { if (!r.url().startsWith(new URL(URL0).origin) && !/^(blob:|data:)/.test(r.url())) external.push(r.url()); });
const cdp = await page.createCDPSession();
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });

async function chooseFile(click, file) {
  const wait = page.waitForFileChooser({ timeout: 15000 });
  await sleep(150);
  await click();
  await (await wait).accept([file]);
}
const idle = async () => {
  await sleep(150);
  await page.waitForFunction(() => !document.querySelector('.busy'), { timeout: 60000 });
  await page.waitForFunction(() => {
    const v = document.querySelector('.viewer').getBoundingClientRect();
    const pages = [...document.querySelectorAll('.page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; });
    const want = `${document.body.dataset.version}:${document.body.dataset.zoom}`;
    return pages.length && pages.every((p) => p.dataset.rendered === want);
  }, { timeout: 30000 }).catch(() => {});
  await sleep(150);
};
const zoom = async () => parseInt(await page.$eval('.zoom', (e) => e.textContent), 10) / 100;
const toast = async () => page.$eval('.toast', (e) => e.textContent).catch(() => '');
const tool = (id) => page.click(`[data-tool="${id}"]`);
async function openFile(file) { await chooseFile(() => page.click('.toolbar button'), file); await sleep(500); await idle(); }
async function pt(x, y) {
  await page.evaluate(() => { document.querySelector('.viewer').scrollTop = 0; });
  await idle();
  const box = await (await page.$('.page[data-index="0"]')).boundingBox();
  const z = await zoom();
  return [box.x + x * z, box.y + y * z];
}
async function save() {
  const before = new Set(fs.readdirSync(OUT));
  await page.click('button[title^="Сохранить"]');
  for (let k = 0; k < 50; k++) {
    await sleep(200);
    const f = fs.readdirSync(OUT).find((x) => !before.has(x) && x.endsWith('.pdf'));
    if (f) { const p = path.join(OUT, f); const b = fs.readFileSync(p); fs.renameSync(p, p + `.${Date.now()}.saved`); return P.open(b); }
  }
  return null;
}
const center = (q) => [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4];
async function drag(from, to) {
  await page.mouse.move(...from); await page.mouse.down();
  await page.mouse.move(to[0], to[1], { steps: 8 }); await page.mouse.up();
  await idle();
}
const selectAll = async () => { await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); };

await page.goto(URL0);

// ================= OCR =================
await openFile(SCAN);
await tool('text');
let [sx, sy] = await pt(150, 70);
await page.mouse.click(sx, sy); await sleep(300);
check('Скан без текста: подсказка про OCR', /OCR/.test(await toast()), (await toast()).slice(0, 80));
const t0 = Date.now();
await page.click('[data-action="ocr"]');
await page.waitForFunction(() => /Распознано страниц/.test(document.querySelector('.toast')?.textContent ?? ''), { timeout: 180000 }).catch(() => {});
const ocrMsg = await toast();
check('OCR кнопкой: распознано без сети', /Распознано страниц: 1/.test(ocrMsg) && !external.length, `${ocrMsg.slice(0, 70)} | ${((Date.now() - t0) / 1000).toFixed(1)} с`);
await idle();
// поиск по распознанному
await page.click('input[placeholder^="Поиск"]').catch(() => {});
await page.keyboard.type('ykdysadyýetini'); await page.keyboard.press('Enter'); await idle();
const sres = await page.$eval('.search-count', (e) => e.textContent).catch(() => '');
check('Поиск по распознанному туркменскому слову', sres === '1/1', sres);
await page.keyboard.press('Escape');
// правка слова на скане
const ref = P.open(fs.readFileSync(SCAN));
await tool('text');
// «поставки» в первой строке: ≈ x 130..185, базовая линия y≈62
[sx, sy] = await pt(160, 57);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input', { timeout: 5000 }).catch(() => {});
const v0 = await page.$eval('.inline-editor input', (e) => e.value).catch(() => null);
check('Правка скана: клик по распознанному слову', v0 === 'поставки', String(v0));
if (v0 !== null) { await selectAll(); await page.keyboard.type('аренды'); await page.keyboard.press('Enter'); await idle(); }
[sx, sy] = await pt(0, 0);
await page.screenshot({ path: path.join(OUT, 'scan-edit.png'), clip: { x: sx, y: sy, width: 450 * (await zoom()), height: 120 * (await zoom()) } });
let saved = await save();
const st = saved ? P.pageText(saved, 0).replace(/\s+/g, ' ') : '';
check('Правка скана сохранена, порядок текста верный', /^\s*Договор аренды №\s?15\/2026 Поставщик/.test(st), st.slice(0, 60));

// ================= перетаскивание =================
await openFile(SHAPES);
const objs0 = (() => { const d = P.open(fs.readFileSync(SHAPES)); return P.listObjects(d, 0); })();
const red = objs0.find((o) => o.type === 'path' && o.fill);
await tool('select');
[sx, sy] = await pt((red.bbox[0] + red.bbox[2]) / 2, (red.bbox[1] + red.bbox[3]) / 2);
let [tx, ty] = await pt((red.bbox[0] + red.bbox[2]) / 2 + 200, (red.bbox[1] + red.bbox[3]) / 2 + 300);
await drag([sx, sy], [tx, ty]);
// строка «Заголовок документа» → вниз на 40
const q1 = P.open(fs.readFileSync(SHAPES)).loadPage(0).search('Заголовок', {})[0][0];
[sx, sy] = await pt(...center(q1));
[tx, ty] = await pt(center(q1)[0] + 100, center(q1)[1] + 40);
await page.mouse.click(sx, sy); await sleep(300);
await drag([sx, sy], [tx, ty]);
// абзац целиком: Shift+клик по второй строке, затем перетащить вправо
const q2 = P.open(fs.readFileSync(SHAPES)).loadPage(0).search('вторая', {})[0][0];
[sx, sy] = await pt(...center(q2));
await page.keyboard.down('Shift'); await page.mouse.click(sx, sy); await page.keyboard.up('Shift'); await sleep(300);
[tx, ty] = await pt(center(q2)[0] + 150, center(q2)[1]);
await drag([sx, sy], [tx, ty]);
saved = await save();
if (saved) {
  const objs = P.listObjects(saved, 0);
  const red2 = objs.find((o) => o.type === 'path' && o.fill);
  check('Перетаскивание фигуры (вектор)', red2 && Math.abs(red2.bbox[0] - red.bbox[0] - 200) < 2 && Math.abs(red2.bbox[1] - red.bbox[1] - 300) < 2, JSON.stringify(red2?.bbox.map(Math.round)));
  const line = objs.find((o) => o.type === 'path' && o.stroke);
  check('Соседняя линия не сдвинулась', line && Math.abs(line.bbox[0] - objs0.find((o) => o.type === 'path' && o.stroke).bbox[0]) < 0.5);
  const qa = saved.loadPage(0).search('Заголовок', {})[0]?.[0];
  check('Перетаскивание строки текста', qa && Math.abs(qa[0] - q1[0] - 100) < 1.5 && Math.abs(qa[1] - q1[1] - 40) < 1.5, JSON.stringify(qa?.slice(0, 2).map(Math.round)));
  const para = ['Первая', 'вторая', 'третья'].map((w) => saved.loadPage(0).search(w, {})[0]?.[0]);
  const orig = ['Первая', 'вторая', 'третья'].map((w) => P.open(fs.readFileSync(SHAPES)).loadPage(0).search(w, {})[0][0]);
  check('Shift+клик: весь абзац сдвинут', para.every((q, k) => q && Math.abs(q[0] - orig[k][0] - 150) < 1.5 && Math.abs(q[1] - orig[k][1]) < 1.5), JSON.stringify(para.map((q) => q?.[0] && Math.round(q[0]))));
  const foot = saved.loadPage(0).search('Подвал', {})[0]?.[0];
  const foot0 = P.open(fs.readFileSync(SHAPES)).loadPage(0).search('Подвал', {})[0][0];
  check('Прочий текст на месте', foot && Math.abs(foot[0] - foot0[0]) < 0.5 && Math.abs(foot[1] - foot0[1]) < 0.5);
} else check('Сохранение после перетаскиваний', false);

// ================= повёрнутый текст =================
await openFile(SHAPES);
await tool('text');
const qr = P.open(fs.readFileSync(SHAPES)).loadPage(0).search('тридцать', {})[0][0];
[sx, sy] = await pt(...center(qr));
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input', { timeout: 5000 }).catch(() => {});
const vr = await page.$eval('.inline-editor input', (e) => e.value).catch(() => null);
check('Повёрнутый текст: клик по слову открывает правку', vr === 'тридцать', String(vr));
if (vr !== null) { await selectAll(); await page.keyboard.type('сорок пять'); await page.keyboard.press('Enter'); await idle(); }
saved = await save();
const rt = saved ? P.pageText(saved, 0) : '';
check('Повёрнутый текст изменён', rt.includes('Наклонная надпись сорок пять'), rt.replace(/\s+/g, ' ').slice(0, 120));
[sx, sy] = await pt(0, 0);
await page.screenshot({ path: path.join(OUT, 'rotated-edit.png'), clip: { x: sx, y: sy, width: 595 * (await zoom()), height: 842 * (await zoom()) } });

check('Нет ошибок в консоли', !errors.length, errors.slice(0, 3).join(' | '));
check('Нет обращений в сеть', !external.length, external.slice(0, 3).join(' '));
await browser.close();
console.log(`Итого: ${results.filter((r) => r.ok).length}/${results.length}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
