// Общие сценарии на PDF от разных генераторов.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as P from '../src/core/pdfops.js';
const here = (f) => new URL(f, import.meta.url);
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));

const SERIF = fs.readFileSync(here('../public/fonts/LiberationSerif-Regular.ttf'));
const SANS = fs.readFileSync(here('../public/fonts/DejaVuSans.ttf'));
const files = process.argv.slice(2).length ? process.argv.slice(2) : ['lo.pdf', 'chrome.pdf', 'rl-std.pdf', 'rl-ttf.pdf', 'xobj.pdf'];
fs.mkdirSync('out', { recursive: true });
const results = [];
const test = (name, fn) => {
  try { const r = fn(); results.push({ name, ok: r !== false && !(r && r.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); }
  catch (e) { results.push({ name, ok: false, note: e.message.slice(0, 140) }); }
};
const fail = (m) => ({ fail: m });

/** первое «нормальное» слово страницы (≥5 букв), его центр в координатах экрана */
function pickWord(d) {
  const st = JSON.parse(d.loadPage(0).toStructuredText('preserve-spans').asJSON());
  for (const b of st.blocks) for (const l of b.lines ?? []) {
    const m = l.text.match(/[A-Za-zА-Яа-яЁё]{5,}/);
    if (!m) continue;
    const q = d.loadPage(0).search(m[0], {})[0]?.[0];
    if (!q) continue;
    return { word: m[0], pt: [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4], line: l.text };
  }
  return null;
}
const others = (t, skip) => t.split('\n').filter((x) => x.trim() && !x.includes(skip)).join('\n');

for (const f of files) {
  const SRC = fs.readFileSync(f);
  const tag = f.replace('.pdf', '');
  const base = P.open(SRC);
  const pick = pickWord(base);
  if (!pick) { results.push({ name: `${tag}: слово не найдено`, ok: false, note: '' }); continue; }
  const textBefore = P.pageText(base, 0);
  const rev = [...pick.word].reverse().join(''); // те же буквы → точно есть в подмножестве шрифта

  for (const [label, nw] of [['той же длины', rev], ['длиннее', rev + rev.slice(0, 2)], ['короче', rev.slice(0, -2)]]) {
    test(`${tag}: замена слова «${pick.word}» (${label})`, () => {
      const d = P.open(SRC);
      const w = P.wordAt(d, 0, ...pick.pt);
      if (!w) return fail('wordAt вернул null');
      const rep = P.replaceInLine(d, 0, w.text, nw, { fallbackFont: SERIF, target: { x: w.x, y: w.y } });
      if (!rep.length) return fail('нечего заменить');
      if (rep[0].overflow) return 'не влезло (честный overflow)';
      const t = P.pageText(d, 0);
      if (!t.includes(nw)) return fail(`нового слова нет в тексте`);
      if (others(t, nw) !== others(textBefore, pick.word)) return fail('изменились другие строки');
      if (label === 'той же длины') {
        fs.writeFileSync(`out/${tag}-before.png`, P.renderPage(base, 0, 1.2));
        fs.writeFileSync(`out/${tag}-replaced.png`, P.renderPage(d, 0, 1.2));
      }
      return `ок, ${JSON.stringify(rep[0])}`;
    });
  }
  test(`${tag}: вставка текста`, () => {
    const d = P.open(SRC);
    P.insertText(d, 0, { x: 300, y: 380, text: 'Вставка Insert', size: 12, fontData: SANS });
    return P.pageText(d, 0).includes('Вставка Insert');
  });
  test(`${tag}: удаление и перенос картинки`, () => {
    const d = P.open(SRC);
    const img = P.listObjects(d, 0).find((o) => o.type === 'image');
    if (!img) return 'картинок нет';
    P.moveImage(d, 0, img, 20, 20);
    const m = P.listObjects(d, 0).find((o) => o.type === 'image');
    if (!m || Math.abs(m.bbox[0] - img.bbox[0] - 20) > 1) return fail('не сдвинулась');
    P.deleteInRect(d, 0, m.bbox, { images: true });
    return !P.listObjects(d, 0).some((o) => o.type === 'image') && P.pageText(d, 0) === textBefore;
  });
  test(`${tag}: сохранение и повторное открытие`, () => {
    const d = P.open(SRC);
    const w = P.wordAt(d, 0, ...pick.pt);
    P.replaceInLine(d, 0, w.text, rev, { fallbackFont: SERIF, target: { x: w.x, y: w.y } });
    const r = P.open(P.save(d));
    return P.pageText(r, 0).includes(rev);
  });
}
for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}${r.note ? '  — ' + r.note : ''}`);
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
