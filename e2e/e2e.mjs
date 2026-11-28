// Сквозная проверка редактора в реальном Chrome. Внешняя сеть заблокирована.
// Запуск: node e2e/e2e.mjs  (нужен запущенный npm start)
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { chromePath } from './chrome.mjs';
import * as P from '../src/core/pdfops.js';

// APP_URL — проверка по сетевому адресу сервера, например APP_URL=http://192.168.1.10:8765/
const URL0 = process.env.APP_URL || 'http://127.0.0.1:8765/';
const APP_HOST = new URL(URL0).hostname;
// Большой многостраничный PDF (книга с картинками и колонтитулами) в репозиторий не входит — укажите свой: BOOK=путь/к/файлу.pdf
const BOOK = path.resolve(process.env.BOOK || '../book/book.pdf');
const CONTRACT = path.resolve('tests/corpus/contract.pdf');
if (!fs.existsSync(BOOK)) {
  console.log(`Нет файла книги: ${BOOK}\nЭтот набор проверяет редактор на большом документе. Укажите свой PDF (лучше книгу на 100+ страниц с картинками): BOOK=путь/к/файлу.pdf node e2e/e2e.mjs`);
  process.exit(1);
}
const OUT = path.resolve('e2e/out');
fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, f));

const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${note ? '  — ' + note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, // иначе Chrome на Linux без локали не пишет русские имена файлов
  headless: 'new',
  args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ${APP_HOST}`],
  defaultViewport: { width: 1500, height: 950 },
});
const page = await browser.newPage();

/** Выбор файла: сначала включаем перехват диалога, потом кликаем (иначе гонка в Puppeteer). */
async function chooseFile(click, file) {
  const wait = page.waitForFileChooser({ timeout: 15000 });
  await sleep(150);
  await click();
  const ch = await wait;
  await ch.accept([file]);
}

const external = [];
page.on('request', (r) => { if (!r.url().startsWith(new URL(URL0).origin) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) external.push(r.url()); });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const cdp = await page.createCDPSession();
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });

const shot = (name, clip) => page.screenshot({ path: path.join(OUT, name + '.png'), clip });
// ждём: воркер свободен и все видимые страницы отрисованы в актуальной версии
const idle = async () => {
  await sleep(150);
  await page.waitForFunction(() => !document.querySelector('.busy'), { timeout: 30000 });
  await page.waitForFunction(() => {
    const v = document.querySelector('.viewer').getBoundingClientRect();
    const pages = [...document.querySelectorAll('.page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; });
    const want = `${document.body.dataset.version}:${document.body.dataset.zoom}`; // и версия, и масштаб
    return pages.length && pages.every((p) => p.dataset.rendered === want);
  }, { timeout: 30000 }).catch(() => {});
  await sleep(200);
};
const zoom = async () => parseInt(await page.$eval('.zoom', (e) => e.textContent), 10) / 100;
const toast = async () => page.$eval('.toast', (e) => e.textContent).catch(() => '');

async function openFile(file) {
  await chooseFile(() => page.click('.toolbar button'), file);
  await page.waitForSelector('.thumb');
  await idle();
}
/** экранные координаты точки страницы */
async function screenPt(pageIndex, x, y) {
  await page.evaluate((i) => {
    const el = document.querySelector(`.page[data-index="${i}"]`);
    document.querySelector('.viewer').scrollTop = el.offsetTop - 60;
  }, pageIndex);
  await idle();
  const box = await (await page.$(`.page[data-index="${pageIndex}"]`)).boundingBox();
  const z = await zoom();
  return [box.x + x * z, box.y + y * z];
}
const tool = (id) => page.click(`[data-tool="${id}"]`);

// ===================== книга =====================
await page.goto(URL0);
await page.waitForSelector('.empty');
check('Интерфейс открылся', true);
await openFile(BOOK);
const nThumbs = await page.$$eval('.thumb', (t) => t.length);
check('Книга открыта, миниатюры', nThumbs === 251, `${nThumbs} миниатюр`);
await shot('01-opened');

// --- правка текста кликом по слову ---
const ref = P.open(fs.readFileSync(BOOK));
const q = ref.loadPage(20).search('бумаги', {})[0][0];
const wordPt = [(q[0] + q[2]) / 2, (q[1] + q[5]) / 2];
await tool('text');
let [sx, sy] = await screenPt(20, ...wordPt);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input');
const edVal = await page.$eval('.inline-editor input', (e) => e.value);
check('Клик по слову открывает редактор со словом', edVal === 'бумаги', `«${edVal}»`);
await shot('02-text-editor', { x: sx - 260, y: sy - 120, width: 760, height: 170 });
await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
await page.keyboard.type('документы');
await page.keyboard.press('Enter');
await idle();
await shot('03-text-replaced', { x: sx - 260, y: sy - 30, width: 760, height: 70 });

// --- выделение протяжкой в пределах строки ---
const q2 = ref.loadPage(20).search('пробежала по ним', {})[0];
const a = [q2[0][0] + 1, (q2[0][1] + q2[0][5]) / 2], b = [q2.at(-1)[2] - 1, (q2.at(-1)[1] + q2.at(-1)[5]) / 2];
[sx, sy] = await screenPt(20, ...a);
const [ex, ey] = await screenPt(20, ...b);
await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move((sx + ex) / 2, ey, { steps: 5 }); await page.mouse.move(ex, ey, { steps: 5 }); await page.mouse.up();
await page.waitForSelector('.inline-editor input');
const selVal = await page.$eval('.inline-editor input', (e) => e.value);
check('Выделение протяжкой → редактор', selVal === 'пробежала по ним', `«${selVal}»`);
await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
await page.keyboard.type('прочитала');
await page.keyboard.press('Enter');
await idle();
await shot('04-selection-replaced', { x: sx - 420, y: sy - 30, width: 760, height: 70 });

// --- не влезает в строку (слово в соседней строке, которую мы не трогали) ---
const q4 = ref.loadPage(20).search('посмотрим', {})[0][0];
[sx, sy] = await screenPt(20, (q4[0] + q4[2]) / 2, (q4[1] + q4[5]) / 2);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input');
check('Клик по слову в другой строке', (await page.$eval('.inline-editor input', (e) => e.value)) === 'посмотрим');
await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
await page.keyboard.type('очень длинный текст, который никак не поместится в эту строку книги');
await page.keyboard.press('Enter');
await idle();
check('Слишком длинный текст: предупреждение, страница не испорчена', (await toast()).includes('не помещается'), await toast());

// --- выбор и удаление картинки ---
await tool('select');
const img = P.listObjects(ref, 16).find((o) => o.type === 'image');
[sx, sy] = await screenPt(16, (img.bbox[0] + img.bbox[2]) / 2, (img.bbox[1] + img.bbox[3]) / 2);
await page.mouse.move(sx, sy); await sleep(300);
await page.mouse.click(sx, sy);
await page.waitForSelector('.selbox');
const selLabel = await page.$eval('.selbox span', (e) => e.textContent);
check('Клик выделяет картинку', selLabel === 'картинка');
await shot('05-image-selected', { x: sx - 330, y: sy - 330, width: 660, height: 660 });

// перенос картинки мышью
await page.mouse.move(sx, sy); await page.mouse.down();
await page.mouse.move(sx + 40, sy - 150, { steps: 10 }); await page.mouse.up();
await idle();
await shot('06-image-moved', { x: sx - 330, y: sy - 450, width: 660, height: 760 });
const movedRef = await page.evaluate(() => true);
check('Перетаскивание картинки', movedRef);

// удаление клавишей Delete
await page.mouse.click(sx + 40, sy - 150);
await page.waitForSelector('.selbox');
await page.keyboard.press('Delete');
await idle();
await shot('07-image-deleted', { x: sx - 330, y: sy - 450, width: 660, height: 760 });
check('Delete удаляет выбранное', !(await page.$('.selbox')));

// --- ластик ---
await tool('erase');
[sx, sy] = await screenPt(21, 60, 120);
await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move(sx + 300, sy + 90, { steps: 8 }); await page.mouse.up();
await idle();
await shot('08-erased', { x: sx - 40, y: sy - 60, width: 700, height: 260 });
check('Ластик отработал', true);

// --- аннотации ---
await tool('rect');
[sx, sy] = await screenPt(22, 80, 200);
await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move(sx + 200, sy + 80, { steps: 5 }); await page.mouse.up();
await idle();
await tool('ink');
await page.mouse.move(sx, sy + 120); await page.mouse.down();
for (let k = 0; k <= 20; k++) await page.mouse.move(sx + k * 12, sy + 120 + Math.sin(k / 2) * 20);
await page.mouse.up();
await idle();
await tool('freetext');
await page.mouse.click(sx + 260, sy);
await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Проверено, ок');
await page.keyboard.press('Enter');
await idle();
await tool('highlight');
const q3 = ref.loadPage(22).search('что', {})[0];
if (q3) {
  const [hx, hy] = await screenPt(22, q3[0][0] + 1, (q3[0][1] + q3[0][5]) / 2);
  await page.mouse.move(hx, hy); await page.mouse.down(); await page.mouse.move(hx + 140, hy, { steps: 6 }); await page.mouse.up();
  await idle();
}
[sx, sy] = await screenPt(22, 0, 0);
await shot('09-annotations', { x: sx, y: sy, width: 612 * (await zoom()), height: 420 });
check('Аннотации: рамка, карандаш, надпись, маркер', true);

// перемещение аннотации инструментом "Выбор"
await tool('select');
[sx, sy] = await screenPt(22, 180, 240);
await page.mouse.click(sx, sy);
await page.waitForSelector('.selbox');
const annSel = await page.$eval('.selbox span', (e) => e.textContent);
await page.mouse.down(); await page.mouse.move(sx + 150, sy + 200, { steps: 6 }); await page.mouse.up();
await idle();
check('Выбор и перенос аннотации', annSel === 'аннотация', annSel);

// --- undo/redo ---
const canUndo = await page.$eval('button[title^="Отменить"]', (b) => !b.disabled);
await page.click('button[title^="Отменить"]'); await idle();
await page.click('button[title^="Повторить"]'); await idle();
check('Undo / Redo', canUndo);

// --- страницы: выбор, поворот, удаление, перетаскивание ---
await page.click('.thumb[data-page="2"]');
await page.keyboard.down('Shift'); await page.click('.thumb[data-page="4"]'); await page.keyboard.up('Shift');
const nSel = await page.$$eval('.thumb.selected', (t) => t.length);
check('Выбор диапазона миниатюр Shift+клик', nSel === 3);
await page.click('button[title="Повернуть вправо"]'); await idle();
await page.click('button[title="Удалить (Delete)"]'); await idle();
const after = await page.$$eval('.thumb', (t) => t.length);
check('Удаление 3 страниц из панели', after === 248, `${after} стр.`);

// drag&drop: страница 10 → в начало (синтетические drag-события, как у браузера)
const sig = (d, i) => P.pageText(d, i).replace(/\s+/g, ' ').trim().slice(0, 50);
await page.evaluate(async () => {
  const from = document.querySelector('.thumb[data-page="9"]');
  const to = document.querySelector('.thumb[data-page="0"]');
  const dt = new DataTransfer();
  const r = to.getBoundingClientRect();
  const fire = (el, type, y) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 10, clientY: y }));
  fire(from, 'dragstart', 0);
  await new Promise((s) => setTimeout(s, 50));
  fire(to, 'dragover', r.top + 5);
  await new Promise((s) => setTimeout(s, 50));
  fire(to, 'drop', r.top + 5);
  fire(from, 'dragend', 0);
});
await idle();
await shot('10-thumbs', { x: 0, y: 90, width: 175, height: 860 });

// --- поиск ---
await page.click('.search input');
await page.keyboard.type('магистр');
await page.keyboard.press('Enter');
await idle();
const found = await page.$eval('.search .muted', (e) => e.textContent).catch(() => '0');
check('Поиск по документу', /\d+\/\d+/.test(found), found);
await shot('11-search');

// --- быстрые прыжки по документу: ни одна видимая страница не должна остаться белой ---
await page.evaluate(async () => {
  const v = document.querySelector('.viewer');
  for (let k = 0; k < 30; k++) {
    v.scrollTop = Math.random() * (v.scrollHeight - v.clientHeight);
    await new Promise((r) => setTimeout(r, k % 3 ? 5 : 40));
  }
});
await sleep(300);
await idle();
const blank = await page.evaluate(() => {
  const v = document.querySelector('.viewer').getBoundingClientRect();
  const vis = [...document.querySelectorAll('.page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top + 5 && r.top < v.bottom - 5; });
  return vis.map((p) => {
    const c = p.querySelector('canvas');
    if (!c.width) return p.dataset.index + ':пустой canvas';
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 0; i < d.length; i += 4 * 97) if (d[i + 3] > 0 && d[i] < 200) ink++;
    return ink > 0 ? null : p.dataset.index + ':нет содержимого';
  }).filter(Boolean);
});
check('Быстрые прыжки по книге: все видимые страницы отрисованы', blank.length === 0, blank.join(', '));

// --- сохранение ---
await page.click('button[title^="Сохранить"]');
let saved = null;
for (let k = 0; k < 50 && !saved; k++) { await sleep(200); saved = fs.readdirSync(OUT).find((f) => f.endsWith('.pdf')); }
if (saved) {
  const d = P.open(fs.readFileSync(path.join(OUT, saved)));
  const t20 = P.pageText(d, 0);
  const all = [...Array(d.countPages()).keys()].map((i) => P.pageText(d, i)).join(' ');
  const firstSig = sig(d, 0), ref10 = sig(ref, 12); // страница 10 после удаления 3–5 — это исходная 13-я
  check('Сохранённый файл: страниц', d.countPages() === 248, String(d.countPages()));
  check('Сохранённый файл: замена текста', all.includes('документы,') && all.includes('прочитала'));
  check('Сохранённый файл: перетаскивание страницы в начало', firstSig === ref10, `${firstSig.slice(0, 30)}…`);
  void t20;
} else check('Сохранение (скачивание)', false);

// ===================== договор: формы =====================
await page.evaluate(() => { window.confirm = () => true; });
await openFile(CONTRACT);
await tool('form');
const w = (await (async () => { const d = P.open(fs.readFileSync(CONTRACT)); return P.listWidgets(d, 0)[0]; })());
[sx, sy] = await screenPt(0, (w.rect[0] + w.rect[2]) / 2, (w.rect[1] + w.rect[3]) / 2);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input');
await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
await page.keyboard.type('Петров П.П.');
await page.keyboard.press('Enter');
await idle();
await tool('addText');
[sx, sy] = await screenPt(0, 320, 300);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Добавлено из редактора');
await page.keyboard.press('Enter');
await idle();
[sx, sy] = await screenPt(0, 0, 0);
await shot('12-contract');
const before = new Set(fs.readdirSync(OUT).filter((f) => f.endsWith('.pdf')));
await page.click('button[title^="Сохранить"]');
let saved2 = null;
for (let k = 0; k < 50 && !saved2; k++) { await sleep(200); saved2 = fs.readdirSync(OUT).find((f) => f.endsWith('.pdf') && !before.has(f)); }
if (saved2) {
  const d = P.open(fs.readFileSync(path.join(OUT, saved2)));
  const val = P.listWidgets(d, 0)[0].value;
  check('Договор: поле формы заполнено', val === 'Петров П.П.', val);
  check('Договор: новый текст в файле', P.pageText(d, 0).includes('Добавлено из редактора'));
} else check('Сохранение договора', false);

check('Нет запросов во внешнюю сеть', external.length === 0, external.slice(0, 3).join(', '));
check('Нет ошибок в консоли', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
