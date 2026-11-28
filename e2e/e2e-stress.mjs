// Нагрузка и интерфейс: HiDPI, масштабы до 500%, лист A0, документ на 1000 страниц, маленький экран,
// повторное открытие, перетаскивание файла в окно, быстрые повторные клики.
// Запуск: BIG=путь/к/большому.pdf A0=путь/к/a0.pdf node e2e/e2e-stress.mjs  (нужен node serve.js)
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { chromePath } from './chrome.mjs';
import * as P from '../src/core/pdfops.js';

// APP_URL — проверка по сетевому адресу сервера, например APP_URL=http://192.168.1.10:8765/
const URL0 = process.env.APP_URL || 'http://127.0.0.1:8765/';
const APP_HOST = new URL(URL0).hostname;
const CONTRACT = path.resolve('tests/corpus/contract.pdf');
const TK = path.resolve('tests/corpus/lo.pdf');
const BIG = process.env.BIG, A0 = process.env.A0;
const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${note ? '  — ' + note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function session(viewport, fn) {
  const browser = await puppeteer.launch({
    executablePath: chromePath(), headless: 'new',
    env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ${APP_HOST}`, '--enable-precise-memory-info'],
    defaultViewport: viewport,
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/^(format error|warning|syntax error):/.test(m.text()) && errors.push(m.text()));
  page.on('dialog', (d) => d.accept());
  const h = {
    page,
    async idle() {
      await sleep(150);
      await page.waitForFunction(() => !document.querySelector('.busy'), { timeout: 120000 });
      await page.waitForFunction(() => {
        const v = document.querySelector('.viewer').getBoundingClientRect();
        const pages = [...document.querySelectorAll('.page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; });
        const want = `${document.body.dataset.version}:${document.body.dataset.zoom}`;
        return pages.length && pages.every((p) => p.dataset.rendered === want);
      }, { timeout: 120000 }).catch(() => {});
      await sleep(100);
    },
    async open(file) {
      const wait = page.waitForFileChooser({ timeout: 15000 });
      await sleep(150);
      await page.click('.toolbar button');
      await (await wait).accept([file]);
      await page.waitForFunction((n) => document.querySelectorAll('.thumb').length > 0 && !document.querySelector('.busy'), { timeout: 120000 });
      await h.idle();
    },
    zoom: async () => parseInt(await page.$eval('.zoom', (e) => e.textContent), 10) / 100,
    async screenPt(i, x, y) {
      const z0 = await h.zoom();
      await page.evaluate((i, x, y, z) => {
        const el = document.querySelector(`.page[data-index="${i}"]`), v = document.querySelector('.viewer');
        v.scrollTop = el.offsetTop + y * z - v.clientHeight / 2;
        v.scrollLeft = el.offsetLeft + x * z - v.clientWidth / 2;
      }, i, x, y, z0);
      await h.idle();
      const box = await (await page.$(`.page[data-index="${i}"]`)).boundingBox();
      const z = await h.zoom();
      return [box.x + x * z, box.y + y * z];
    },
    canvasInfo: () => page.evaluate(() => [...document.querySelectorAll('.page')].filter((p) => p.querySelector('canvas').width).map((p) => {
      const c = p.querySelector('canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let ink = 0; for (let i = 0; i < d.length; i += 4 * 211) if (d[i] < 200) ink++;
      return { i: +p.dataset.index, w: c.width, h: c.height, ink };
    })),
    heapMB: () => page.evaluate(() => Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576)),
    errors,
  };
  await page.goto(URL0);
  try { await fn(h); } finally { await browser.close(); }
  return errors;
}

// ---------- 1. HiDPI: экран с плотностью 2, клики по словам на разных масштабах ----------
let errs = await session({ width: 1400, height: 900, deviceScaleFactor: 2 }, async (h) => {
  const { page } = h;
  await h.open(CONTRACT);
  const q = P.open(fs.readFileSync(CONTRACT)).loadPage(0).search('Сумма', {})[0][0];
  const c = [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4];
  await page.click('[data-tool="text"]');
  for (const clicks of [0, 4, 7]) {
    for (let k = 0; k < clicks; k++) await page.click('button[title="Увеличить"]');
    await h.idle();
    const [sx, sy] = await h.screenPt(0, ...c);
    await page.mouse.click(sx, sy);
    await page.waitForSelector('.inline-editor input', { timeout: 5000 }).catch(() => {});
    const v = await page.$eval('.inline-editor input', (e) => e.value).catch(() => null);
    const z = Math.round((await h.zoom()) * 100);
    const cv = (await h.canvasInfo()).find((x) => x.i === 0);
    check(`HiDPI ×2, масштаб ${z}%: клик попадает в слово`, v === 'Сумма', String(v));
    const leftEdge = await page.evaluate(() => { const v = document.querySelector('.viewer'); v.scrollLeft = 0; return document.querySelector('.page[data-index="0"]').getBoundingClientRect().left - v.getBoundingClientRect().left; });
    check(`HiDPI ×2, масштаб ${z}%: левый край страницы виден`, leftEdge >= 0, `отступ ${Math.round(leftEdge)}px`);
    check(`HiDPI ×2, масштаб ${z}%: страница отрисована, ≤16 Мпикс`, cv && cv.ink > 0 && cv.w * cv.h <= 16.1e6, cv ? `${cv.w}×${cv.h}` : 'нет canvas');
    await page.keyboard.press('Escape');
  }
});
check('HiDPI: без ошибок в консоли', errs.length === 0, errs.slice(0, 2).join(' | '));

// ---------- 2. лист A0 ----------
if (A0) {
  errs = await session({ width: 1400, height: 900 }, async (h) => {
    const { page } = h;
    const t = Date.now();
    await h.open(A0);
    for (let k = 0; k < 6; k++) await page.click('button[title="Увеличить"]');
    await h.idle();
    const cv = await h.canvasInfo();
    check('Лист A0 при большом масштабе: отрисован, ≤16 Мпикс', cv.length && cv.every((x) => x.ink > 0 && x.w * x.h <= 16.1e6), cv.map((x) => `${x.w}×${x.h}`).join(', ') + `, ${Date.now() - t} мс`);
  });
  check('A0: без ошибок в консоли', errs.length === 0, errs.slice(0, 2).join(' | '));
}

// ---------- 3. 1000 страниц ----------
if (BIG) {
  errs = await session({ width: 1400, height: 900 }, async (h) => {
    const { page } = h;
    let t = Date.now();
    await h.open(BIG);
    const n = await page.$$eval('.thumb', (x) => x.length);
    check(`1000 страниц: открытие`, n > 1000, `${n} стр. за ${Date.now() - t} мс`);
    const heap0 = await h.heapMB();
    t = Date.now();
    await page.click('.pager input'); await page.keyboard.type('900'); await page.keyboard.press('Enter'); // как человек: щёлкнул и набрал
    await h.idle();
    const cv = await h.canvasInfo();
    check('1000 страниц: переход к стр. 900', cv.some((x) => x.i >= 898 && x.i <= 901 && x.ink > 0), `${Date.now() - t} мс`);
    // прокрутка всего документа рывками
    t = Date.now();
    await page.evaluate(async () => { const v = document.querySelector('.viewer'); for (let k = 0; k <= 40; k++) { v.scrollTop = (v.scrollHeight * k) / 40; await new Promise((r) => setTimeout(r, 30)); } });
    await h.idle();
    const live = await page.evaluate(() => [...document.querySelectorAll('.page canvas')].filter((c) => c.width).length);
    const heap1 = await h.heapMB();
    check('1000 страниц: после прокрутки живых canvas немного (память освобождается)', live < 30, `живых canvas: ${live}, JS heap ${heap0}→${heap1} МБ, ${Date.now() - t} мс`);
    t = Date.now();
    await page.click('.search input'); await page.keyboard.type('бумаги'); await page.keyboard.press('Enter');
    await h.idle();
    const found = await page.$eval('.search .muted', (e) => e.textContent).catch(() => '0');
    check('1000 страниц: поиск по всему документу', /\/\d+/.test(found), `${found} за ${Date.now() - t} мс`);
    t = Date.now();
    await page.click('.thumb[data-page="5"]'); await page.click('button[title="Удалить (Delete)"]'); await h.idle();
    check('1000 страниц: удаление страницы', (await page.$$eval('.thumb', (x) => x.length)) === n - 1, `${Date.now() - t} мс`);
    const OUT = path.resolve('e2e/out-stress'); fs.mkdirSync(OUT, { recursive: true }); for (const f of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, f));
    const cdp = await page.createCDPSession(); await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });
    t = Date.now();
    await page.click('button[title^="Сохранить"]');
    let f = null; for (let k = 0; k < 300 && !f; k++) { await sleep(200); f = fs.readdirSync(OUT).find((x) => x.endsWith('.pdf')); }
    check('1000 страниц: сохранение', f && P.open(fs.readFileSync(path.join(OUT, f))).countPages() === n - 1, f ? `${(fs.statSync(path.join(OUT, f)).size / 1048576).toFixed(1)} МБ за ${Date.now() - t} мс` : 'нет файла');
  });
  check('1000 страниц: без ошибок в консоли', errs.length === 0, errs.slice(0, 2).join(' | '));
}

// ---------- 4. маленький экран, повторное открытие, drag&drop, быстрые клики ----------
errs = await session({ width: 1024, height: 680 }, async (h) => {
  const { page } = h;
  await h.open(CONTRACT);
  const layout = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const tools = [...document.querySelectorAll('.toolbar button')].filter((b) => b.offsetParent);
    const off = tools.filter((b) => { const r = b.getBoundingClientRect(); return r.right > vw + 1 || r.left < -1; }).map((b) => b.title || b.textContent);
    const tb = document.querySelector('.toolbar').getBoundingClientRect().height;
    return { off, hScroll: document.documentElement.scrollWidth > vw, toolbarH: Math.round(tb), viewerH: Math.round(document.querySelector('.viewer').getBoundingClientRect().height) };
  });
  fs.mkdirSync('e2e/out-stress', { recursive: true });
  await page.screenshot({ path: 'e2e/out-stress/small-screen.png' });
  check('Экран 1024×680: все кнопки видны, без горизонтальной прокрутки', layout.off.length === 0 && !layout.hScroll, JSON.stringify(layout));
  check('Экран 1024×680: под документ остаётся больше половины высоты', layout.viewerH > 680 / 2, `тулбар ${layout.toolbarH}px, документ ${layout.viewerH}px`);

  // состояние перед повторным открытием
  await page.click('.thumb[data-page="1"]'); await page.keyboard.down('Shift'); await page.click('.thumb[data-page="3"]'); await page.keyboard.up('Shift');
  await page.click('.search input'); await page.keyboard.type('Сумма'); await page.keyboard.press('Enter'); await h.idle();
  await page.click('[data-tool="select"]');
  // перетаскивание PDF в окно (файл из «проводника»)
  const b64 = fs.readFileSync(TK).toString('base64');
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'tk.pdf', { type: 'application/pdf' }));
    const el = document.querySelector('.app');
    el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, b64);
  await page.waitForFunction(() => document.querySelector('.file')?.textContent.startsWith('tk.pdf'), { timeout: 15000 }).catch(() => {});
  await h.idle();
  const st = await page.evaluate(() => ({
    file: document.querySelector('.file').textContent, thumbs: document.querySelectorAll('.thumb').length,
    selected: document.querySelectorAll('.thumb.selected').length, hits: document.querySelectorAll('.hit').length,
    counter: document.querySelector('.search .muted')?.textContent ?? null, label: document.querySelector('.side-actions .muted').textContent,
  }));
  check('Перетаскивание PDF в окно открывает его', st.file.startsWith('tk.pdf') && st.thumbs === 1, JSON.stringify(st));
  check('Новый документ: выделение страниц и результаты поиска сброшены', st.selected === 0 && st.hits === 0 && st.counter === null, JSON.stringify(st));

  // быстрые повторные клики: 10 поворотов подряд без ожидания
  await page.click('.thumb[data-page="0"]');
  for (let k = 0; k < 10; k++) page.click('button[title="Повернуть вправо"]');
  await sleep(500); await h.idle();
  const OUT = path.resolve('e2e/out-stress'); fs.mkdirSync(OUT, { recursive: true }); for (const f of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, f));
  const cdp = await page.createCDPSession(); await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });
  await page.click('button[title^="Сохранить"]');
  let f = null; for (let k = 0; k < 50 && !f; k++) { await sleep(200); f = fs.readdirSync(OUT).find((x) => x.endsWith('.pdf')); }
  const rot = f ? P.open(fs.readFileSync(path.join(OUT, f))).findPage(0).getInheritable('Rotate').asNumber() : null;
  check('10 быстрых поворотов подряд: итог 10×90° = 180°', rot === 180, String(rot));
  // 10 быстрых отмен
  for (let k = 0; k < 10; k++) page.click('button[title^="Отменить"]').catch(() => {});
  await sleep(500); await h.idle();
  const canUndo = await page.$eval('button[title^="Отменить"]', (b) => !b.disabled);
  check('10 быстрых отмен: всё откатилось, отменять больше нечего', !canUndo);
});
check('Маленький экран и прочее: без ошибок в консоли', errs.length === 0, errs.slice(0, 2).join(' | '));

console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
