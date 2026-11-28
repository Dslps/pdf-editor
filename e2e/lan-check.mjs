// Проверка работы по сетевому адресу: OCR в небезопасном контексте (http://IP), два сеанса подряд, страница «О программе».
// Кэш моделей OCR видно в журнале сервера (node serve.js --log): во 2-м сеансе *.traineddata отвечают 304.
// Запуск: APP_URL=http://<адрес>:8765/ node e2e/lan-check.mjs
import path from 'node:path';
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';
import { chromePath } from './chrome.mjs';
const URL0 = process.env.APP_URL;
const host = new URL(URL0).hostname;
const dir = path.resolve('e2e/out-lan'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const browser = await puppeteer.launch({ executablePath: chromePath(), headless: 'new', userDataDir: path.join(dir, 'profile'),
  args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}`] });
for (const round of [1, 2]) {
  const page = await browser.newPage();
  await page.goto(URL0, { waitUntil: 'networkidle0' });
  if (round === 1) console.log('isSecureContext =', await page.evaluate(() => isSecureContext));
  const [fc] = await Promise.all([page.waitForFileChooser(), page.click('.toolbar button')]);
  await fc.accept([path.resolve('tests/corpus/scan-ocr.pdf')]);
  await new Promise((r) => setTimeout(r, 1500));
  await page.click('[data-action="ocr"]');
  await page.waitForFunction(() => /Распознано страниц/.test(document.querySelector('.toast')?.textContent ?? ''), { timeout: 180000 });
  console.log(`сеанс ${round}: OCR выполнен`);
  await page.close();
}
const p = await browser.newPage();
await p.goto(URL0 + 'about.html');
const href = await p.$eval('a[href="source.tar.gz"]', (a) => a.href);
const st = await p.evaluate(async (u) => { const r = await fetch(u); return [r.status, (await r.arrayBuffer()).byteLength]; }, href);
console.log('about.html → source.tar.gz:', st.join(' / '), 'байт');
const links = await p.$$eval('a[href]', (as) => as.map((a) => a.href).filter((h) => h.startsWith(location.origin)));
for (const l of links) { const s = await p.evaluate(async (u) => (await fetch(u, { method: 'HEAD' })).status, l); if (s !== 200) console.log('битая ссылка', l, s); }
console.log('локальных ссылок проверено:', links.length);
await browser.close();
