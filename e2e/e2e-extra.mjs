// Дополнительные сквозные сценарии: пароль, битый файл, масштабы, повёрнутые страницы,
// картинка/овал/заметка, операции со страницами, заменить все + undo, впечатать, несохранённые правки.
// Запуск: node e2e/e2e-extra.mjs (нужен запущенный node serve.js)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { chromePath } from './chrome.mjs';
import * as P from '../src/core/pdfops.js';

// APP_URL — проверка по сетевому адресу сервера, например APP_URL=http://192.168.1.10:8765/
const URL0 = process.env.APP_URL || 'http://127.0.0.1:8765/';
const APP_HOST = new URL(URL0).hostname;
const CONTRACT = path.resolve('tests/corpus/contract.pdf');
const PNG = path.resolve('tests/corpus/img.png');
const OUT = path.resolve('e2e/out-extra');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const ENC = path.join(OUT, 'enc.pdf');
execFileSync('qpdf', ['--encrypt', 'секрет', 'owner', '256', '--', CONTRACT, ENC]);
const BROKEN = path.join(OUT, 'broken.pdf');
fs.writeFileSync(BROKEN, 'это не pdf');

const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${note ? '  — ' + note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, // иначе Chrome на Linux без локали не пишет русские имена файлов headless: 'new',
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

const errors = [], external = [];
page.on('pageerror', (e) => errors.push(e.message));
// предупреждения MuPDF при починке битых файлов — ожидаемы, это не ошибки интерфейса
page.on('console', (m) => m.type() === 'error' && !/^(format error|warning):/.test(m.text()) && errors.push(m.text()));
page.on('request', (r) => { if (!r.url().startsWith(new URL(URL0).origin) && !/^(blob:|data:)/.test(r.url())) external.push(r.url()); });
const dialogs = []; // очередь ответов на prompt/confirm
const seenDialogs = [];
page.on('dialog', async (d) => {
  seenDialogs.push(d.message());
  const a = dialogs.shift();
  if (a === false) await d.dismiss(); else await d.accept(a === true || a === undefined ? undefined : a);
});
const cdp = await page.createCDPSession();
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });

const idle = async () => {
  await sleep(150);
  await page.waitForFunction(() => !document.querySelector('.busy'), { timeout: 30000 });
  await page.waitForFunction(() => {
    const v = document.querySelector('.viewer').getBoundingClientRect();
    const pages = [...document.querySelectorAll('.page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; });
    const want = `${document.body.dataset.version}:${document.body.dataset.zoom}`; // и версия, и масштаб
    return pages.length && pages.every((p) => p.dataset.rendered === want);
  }, { timeout: 30000 }).catch(() => {});
  await sleep(150);
};
const zoom = async () => parseInt(await page.$eval('.zoom', (e) => e.textContent), 10) / 100;
const toast = async () => page.$eval('.toast', (e) => e.textContent).catch(() => '');
const tool = (id) => page.click(`[data-tool="${id}"]`);
const nPages = () => page.$$eval('.thumb', (t) => t.length);
async function openFile(file) {
  await chooseFile(() => page.click('.toolbar button'), file);
  await sleep(500);
  await idle();
}
async function screenPt(i, x, y) {
  await page.evaluate((i) => { const el = document.querySelector(`.page[data-index="${i}"]`); document.querySelector('.viewer').scrollTop = el.offsetTop - 60; }, i);
  await idle();
  const box = await (await page.$(`.page[data-index="${i}"]`)).boundingBox();
  const z = await zoom();
  return [box.x + x * z, box.y + y * z];
}
const center = (q) => [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4];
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
const selectAll = async () => { await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); };

await page.goto(URL0);

// ---------- пароль ----------
dialogs.push('неверный', 'секрет');
await openFile(ENC);
check('Файл с паролем: спросил, отклонил неверный, открыл с верным',
  (await nPages()) === 4 && seenDialogs.length === 2 && /защищён паролем/.test(seenDialogs[0]) && /Неверный/.test(seenDialogs[1]), seenDialogs.join(' / '));

// ---------- битый файл ----------
await openFile(BROKEN);
const t1 = await toast();
check('Битый файл: понятная ошибка, текущий документ не потерян', /повреждён/.test(t1) && (await nPages()) === 4, t1.slice(0, 70));

// ---------- открыть договор ----------
await openFile(CONTRACT);
const ref = P.open(fs.readFileSync(CONTRACT));
const qSum = ref.loadPage(0).search('Сумма', {})[0][0];

// ---------- клик по слову на разных масштабах ----------
for (const steps of [3, -5]) {
  const btn = steps > 0 ? 'button[title="Увеличить"]' : 'button[title="Уменьшить"]';
  for (let k = 0; k < Math.abs(steps); k++) await page.click(btn);
  await idle();
  await tool('text');
  const [sx, sy] = await screenPt(0, ...center(qSum));
  await page.mouse.click(sx, sy);
  await page.waitForSelector('.inline-editor input', { timeout: 5000 }).catch(() => {});
  const v = await page.$eval('.inline-editor input', (e) => e.value).catch(() => null);
  check(`Клик по слову при масштабе ${Math.round((await zoom()) * 100)}%`, v === 'Сумма', String(v));
  await page.keyboard.press('Escape');
}
await page.click('button[title="По ширине"]'); await idle();
check('Кнопка «по ширине»', (await zoom()) > 1.3, `${Math.round((await zoom()) * 100)}%`);
// вернём ровно 125% для предсказуемости
while ((await zoom()) > 1.26) { await page.click('button[title="Уменьшить"]'); await sleep(50); }
while ((await zoom()) < 1.24) { await page.click('button[title="Увеличить"]'); await sleep(50); }
await idle();

// ---------- повёрнутая страница ----------
await page.click('.thumb[data-page="0"]');
await page.click('button[title="Повернуть вправо"]'); await idle();
const rot = P.open(fs.readFileSync(CONTRACT)); P.rotatePage(rot, 0, 90);
const qSumR = rot.loadPage(0).search('Сумма', {})[0][0];
await tool('text');
let [sx, sy] = await screenPt(0, ...center(qSumR));
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor input', { timeout: 5000 }).catch(() => {});
const vr = await page.$eval('.inline-editor input', (e) => e.value).catch(() => null);
check('Повёрнутая страница: клик по слову', vr === 'Сумма', String(vr));
if (vr) { await selectAll(); await page.keyboard.type('Итого'); await page.keyboard.press('Enter'); await idle(); }
await tool('addText');
const addAt = [60, 80];
[sx, sy] = await screenPt(0, ...addAt);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Надпись на повёрнутой');
await page.keyboard.press('Enter'); await idle();
[sx, sy] = await screenPt(0, 0, 0);
await page.screenshot({ path: path.join(OUT, 'rotated.png'), clip: { x: sx, y: sy, width: 792 * (await zoom()), height: 420 } });

// ---------- картинка, овал, заметка (стр. 2) ----------
await tool('image');
[sx, sy] = await screenPt(1, 330, 260);
await chooseFile(() => page.mouse.click(sx, sy), PNG); await idle();
await tool('ellipse');
[sx, sy] = await screenPt(1, 60, 470);
await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move(sx + 180, sy + 90, { steps: 5 }); await page.mouse.up(); await idle();
await tool('note');
[sx, sy] = await screenPt(1, 520, 60);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Проверить реквизиты'); await page.keyboard.press('Enter'); await idle();
[sx, sy] = await screenPt(1, 0, 0);
await page.screenshot({ path: path.join(OUT, 'page2.png'), clip: { x: sx, y: sy, width: 612 * (await zoom()), height: 760 } });

// ---------- страницы: пустая, вставка PDF, извлечение ----------
await page.click('.thumb[data-page="1"]');
await page.click('button[title^="Пустая страница"]'); await idle();
check('+ пустая страница', (await nPages()) === 5);
await page.click('.thumb[data-page="4"]');
await chooseFile(() => page.click('button[title^="Вставить страницы из другого PDF"]'), CONTRACT); await idle();
check('+ PDF (4 страницы в конец)', (await nPages()) === 9, String(await nPages()));
await page.click('.thumb[data-page="0"]');
await page.keyboard.down('Shift'); await page.click('.thumb[data-page="1"]'); await page.keyboard.up('Shift');
const before = new Set(fs.readdirSync(OUT));
await page.click('button[title^="Сохранить выбранные страницы"]');
let ext = null;
for (let k = 0; k < 40 && !ext; k++) { await sleep(200); ext = fs.readdirSync(OUT).find((f) => !before.has(f) && f.endsWith('.pdf')); }
if (ext) {
  const e = P.open(fs.readFileSync(path.join(OUT, ext)));
  fs.renameSync(path.join(OUT, ext), path.join(OUT, 'extracted.saved'));
  check('Извлечь 2 страницы в файл', e.countPages() === 2 && P.pageText(e, 1).includes('Страница 2'), ext);
} else check('Извлечь 2 страницы в файл', false);
await page.click('button:has-text("Снять")').catch(async () => {
  const b = await page.$$('.side-actions button'); for (const x of b) if ((await x.evaluate((n) => n.textContent)) === 'Снять') await x.click();
});

// ---------- клик мимо редактора применяет ввод; подсказка на странице без текста ----------
// уведомление «Сохранено: …» может лежать поверх страницы (его ширина зависит от имени файла) — закрываем, как пользователь
if (await page.$('.toast')) { await page.click('.toast'); await sleep(200); }
await tool('addText');
[sx, sy] = await screenPt(1, 330, 600); // внутри окна при 125%
await page.mouse.click(sx, sy); await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Применено кликом');
await page.mouse.click(sx - 250, sy - 250); // мимо редактора
await idle();
check('Клик мимо редактора применяет ввод', !(await page.$('.inline-editor')) && (await page.evaluate(() => document.body.dataset.version)) !== '0');
await tool('text');
[sx, sy] = await screenPt(2, 300, 400); // вставленная пустая страница
await page.mouse.click(sx, sy); await sleep(600);
const t3 = await toast();
check('Пустая страница + «Правка текста»: подсказка', /нет текстового слоя/.test(t3), t3.slice(0, 60));

// ---------- добавить текст → Ctrl+Z → добавить снова (MuPDF не откатывает свой кэш шрифтов) ----------
await tool('addText');
[sx, sy] = await screenPt(1, 330, 640);
await page.mouse.click(sx, sy); await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('Отменённый'); await page.keyboard.press('Enter'); await idle();
await page.keyboard.down('Control'); await page.keyboard.press('KeyZ'); await page.keyboard.up('Control'); await idle();
await page.mouse.click(sx, sy); await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('После отмены'); await page.keyboard.press('Enter'); await idle();

// ---------- поиск без учёта регистра и переключатель «Аа» ----------
await page.click('.search input', { clickCount: 3 }); await page.keyboard.type('сумма'); await page.keyboard.press('Enter'); await idle();
const ci = await page.$eval('.search .muted', (e) => e.textContent).catch(() => '0');
await page.click('button[aria-pressed]'); // включить «Аа»
await page.click('.search input', { clickCount: 3 }); await page.keyboard.type('сумма'); await page.keyboard.press('Enter'); await idle();
const cs = await page.$eval('.search .muted', (e) => e.textContent).catch(() => 'нет');
await page.click('button[aria-pressed]'); // выключить
await page.click('.search input', { clickCount: 3 }); await page.keyboard.press('Backspace'); await page.keyboard.press('Escape');
check('Поиск «сумма»: без регистра находит, с «Аа» — нет', /^1\//.test(ci) && cs === 'нет', `без регистра: ${ci}, с регистром: ${cs}`);

// ---------- заменить все + один undo ----------
await page.click('.search input');
await page.keyboard.type('Страница');
await page.click('button[title="Заменить во всём документе"]');
await page.type('.search input[placeholder^="Заменить"]', 'Лист');
const replaceBtn = await page.$$('.search button');
for (const b of replaceBtn) if ((await b.evaluate((n) => n.textContent)) === 'Заменить все') await b.click();
await idle();
const t2 = await toast();
check('Заменить все (8 вхождений на 9 страницах)', /Заменено: 8/.test(t2), t2);
await page.click('button[title^="Отменить"]'); await idle();
await page.$eval('.search input', (e) => (e.value = ''));
await page.click('.search input', { clickCount: 3 }); await page.keyboard.type('Страница'); await page.keyboard.press('Enter'); await idle();
const cnt = await page.$eval('.search .muted', (e) => e.textContent).catch(() => '0');
check('Один undo откатывает всю замену', /\/8$/.test(cnt), cnt);
await page.keyboard.press('Escape');
await page.click('button[title^="Повторить"]'); await idle();

// ---------- впечатать ----------
await tool('form'); await idle();
const widgetsBefore = (await page.$$('.widget')).length;
dialogs.push(true);
const flatBtn = await page.$$('.options button');
for (const b of flatBtn) if ((await b.evaluate((n) => n.textContent)).startsWith('Впечатать')) await b.click();
await idle();
const widgetsAfter = (await page.$$('.widget')).length;
await tool('select'); await idle();
[sx, sy] = await screenPt(1, 150, 515); // где был овал
await page.mouse.click(sx, sy); await sleep(400);
const selAfter = await page.$eval('.selbox span', (e) => e.textContent).catch(() => 'ничего');
check('Впечатать: поля и аннотации стали частью страницы', widgetsBefore > 0 && widgetsAfter === 0 && selAfter !== 'аннотация', `полей ${widgetsBefore}→${widgetsAfter}, клик по овалу: ${selAfter}`);

// ---------- сохранение и проверка файла ----------
const d = await save();
if (d) {
  const all = [...Array(d.countPages()).keys()].map((i) => P.pageText(d, i)).join('\n');
  const rotP0 = d.findPage(0).getInheritable('Rotate').asNumber();
  const lines = JSON.parse(d.loadPage(0).toStructuredText('preserve-spans').asJSON()).blocks.flatMap((b) => b.lines ?? []);
  const added = lines.find((l) => l.text.includes('Надпись на повёрнутой'));
  check('Файл: 9 страниц, стр.1 повёрнута на 90°', d.countPages() === 9 && rotP0 === 90, `${d.countPages()} стр., rotate=${rotP0}`);
  check('Файл: замена на повёрнутой странице', /Итого: 125 000 манат/.test(P.pageText(d, 0)));
  check('Файл: новый текст на повёрнутой странице ровный и там, где кликнули',
    added && added.bbox.w > added.bbox.h && Math.abs(added.bbox.x - addAt[0]) < 4 && Math.abs(added.bbox.y + added.bbox.h * 0.2 - addAt[1]) < 12,
    added ? `bbox x=${added.bbox.x.toFixed(0)} y=${added.bbox.y.toFixed(0)} w=${added.bbox.w.toFixed(0)} h=${added.bbox.h.toFixed(0)}` : 'не найден');
  check('Файл: вставленная картинка на стр. 2', P.listObjects(d, 1).filter((o) => o.type === 'image').length === 2);
  check('Файл: текст, применённый кликом мимо', P.pageText(d, 1).includes('Применено кликом'));
  check('Файл: текст, добавленный после Ctrl+Z, на месте', P.pageText(d, 1).includes('После отмены') && !P.pageText(d, 1).includes('Отменённый'));
  check('Файл: замена во всех страницах (после redo)', !all.includes('Страница') && (all.match(/Лист \d/g) ?? []).length === 8);
  check('Файл: аннотаций и полей нет (впечатаны)', [...Array(d.countPages()).keys()].every((i) => P.listAnnotations(d, i).length === 0 && P.listWidgets(d, i).length === 0));
} else check('Сохранение', false);

// ---------- несохранённые правки ----------
await tool('addText');
[sx, sy] = await screenPt(0, 100, 300);
await page.mouse.click(sx, sy); await page.waitForSelector('.inline-editor textarea');
await page.keyboard.type('несохранённое'); await page.keyboard.press('Enter'); await idle();
const nBefore = seenDialogs.length;
dialogs.push(false); // «Отмена» в вопросе о несохранённых изменениях
await page.click('.toolbar button'); await sleep(600);
check('Открыть другой файл при несохранённых правках: спрашивает', seenDialogs.length === nBefore + 1 && /несохранённые/.test(seenDialogs.at(-1)), seenDialogs.at(-1));

// ---------- подписанный PDF: предупреждение при открытии ----------
dialogs.push(true); // «несохранённые изменения — открыть?»
await openFile(path.resolve('tests/corpus/signed.pdf'));
await sleep(300);
const tw = await toast();
check('Подписанный PDF: предупреждение о подписи', /подписан/.test(tw), tw.slice(0, 70));

// ---------- формы: выпадающий список выбирается из вариантов ----------
await openFile(path.resolve('tests/corpus/forms.pdf'));
await tool('form'); await idle();
const fd = P.open(fs.readFileSync(path.resolve('tests/corpus/forms.pdf')));
const city = P.listWidgets(fd, 0).find((w) => w.name === 'city');
[sx, sy] = await screenPt(0, (city.rect[0] + city.rect[2]) / 2, (city.rect[1] + city.rect[3]) / 2);
await page.mouse.click(sx, sy);
await page.waitForSelector('.inline-editor select', { timeout: 5000 }).catch(() => {});
const opts = await page.$$eval('.inline-editor select option', (o) => o.map((x) => x.value)).catch(() => []);
check('Форма: выпадающий список показывает варианты', opts.includes('Mary') && opts.includes('Turkmenabat'), opts.join(', '));
if (opts.length) { await page.select('.inline-editor select', 'Turkmenabat'); await page.keyboard.press('Enter'); await idle(); }
const fsaved = await save();
check('Форма: выбранный вариант сохранён', fsaved && P.listWidgets(fsaved, 0).find((w) => w.name === 'city')?.value === 'Turkmenabat');

check('Нет запросов во внешнюю сеть', external.length === 0, external.slice(0, 3).join(', '));
check('Нет ошибок в консоли', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
