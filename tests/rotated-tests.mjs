// Правка повёрнутого текста: разные углы, страница с /Rotate, абзац под углом, соседи не страдают.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as mupdf from 'mupdf';
import * as P from '../src/core/pdfops.js';
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const fam = (n) => ({ regular: fs.readFileSync(FD + n + '-Regular.ttf'), bold: fs.readFileSync(FD + n + '-Bold.ttf'), italic: fs.readFileSync(FD + n + '-Italic.ttf'), boldItalic: fs.readFileSync(FD + n + '-BoldItalic.ttf') });
const FB = { serif: fam('LiberationSerif'), sans: fam('LiberationSans') };
fs.mkdirSync('out', { recursive: true });
const results = [];
const fail = (m) => ({ fail: m });
const test = (name, fn) => { try { const r = fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: 'исключение: ' + e.message.slice(0, 200) }); } };
const shot = (d, name, k = 0) => fs.writeFileSync(`out/${name}.png`, P.renderPage(d, k, 1.3));
const reopen = (d) => P.open(P.save(d));

/** Документ: на странице горизонтальная строка и строки под углами. rotate — /Rotate страницы. */
function build(rotate = 0) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addFont(new mupdf.Font('LiberationSerif', fs.readFileSync(FD + 'LiberationSerif-Regular.ttf')));
  const res = doc.newDictionary(); const fd = doc.newDictionary(); fd.put('F1', font); res.put('Font', fd);
  // кодируем Unicode → GID для Identity-H
  const f = new mupdf.Font('LiberationSerif', fs.readFileSync(FD + 'LiberationSerif-Regular.ttf'));
  const hex = (s) => [...s].map((ch) => f.encodeCharacter(ch.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const rot = (deg, x, y) => { const t = deg * Math.PI / 180; return `${Math.cos(t).toFixed(6)} ${Math.sin(t).toFixed(6)} ${(-Math.sin(t)).toFixed(6)} ${Math.cos(t).toFixed(6)} ${x} ${y}`; };
  let ops = 'BT /F1 12 Tf\n';
  ops += `1 0 0 1 60 780 Tm <${hex('Горизонтальная строка остаётся на месте')}> Tj\n`;
  ops += `${rot(90, 40, 300)} Tm <${hex('Вертикально снизу вверх проверка')}> Tj\n`;
  ops += `${rot(30, 120, 420)} Tm <${hex('Под углом тридцать градусов')}> Tj\n`;
  ops += `${rot(-45, 120, 650)} Tm <${hex('Минус сорок пять градусов')}> Tj\n`;
  ops += `${rot(180, 540, 120)} Tm <${hex('Вверх ногами текст')}> Tj\n`;
  // абзац под углом 90: три строки, правая граница по ширине
  const para = ['Первая строка абзаца, повернутого', 'на девяносто градусов, проверяем', 'перенос слов по строкам.'];
  para.forEach((t, k) => { ops += `${rot(90, 480 + k * 15, 250)} Tm <${hex(t)}> Tj\n`; });
  ops += 'ET';
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], rotate, res, ops));
  return P.open(doc.saveToBuffer('').asUint8Array().slice());
}

const cases = [
  ['90°', 'проверка', 'тест пройден'],
  ['30°', 'тридцать', 'тридцать пять'],
  ['−45°', 'сорок', 'шестьдесят'],
  ['180°', 'ногами', 'тормашками'],
];
for (const rotate of [0, 90]) {
  for (const [label, old, nw] of cases) {
    test(`/Rotate ${rotate}, строка ${label}: «${old}» → «${nw}»`, () => {
      const d = build(rotate);
      const t0 = P.pageText(d, 0);
      const r = P.replaceInLine(d, 0, old, nw, { fallbackFonts: FB });
      shot(d, `rot-${rotate}-${label.replace(/\W/g, '')}`);
      const t1 = P.pageText(reopen(d), 0);
      const horiz = t1.includes('Горизонтальная строка остаётся на месте');
      // остальные строки не тронуты
      const others = ['Горизонтальная строка', 'Вертикально снизу', 'Под углом', 'Минус', 'Вверх ногами', 'Первая строка']
        .filter((s) => t0.includes(s) && !s.includes(old)).filter((s) => !t1.includes(s) && !(old === 'ногами' && s === 'Вверх ногами'));
      if (!r.length || r[0].unsupported || r[0].overflow) return fail(JSON.stringify(r));
      if (!t1.includes(nw)) return fail(`нового текста нет: ${t1.replace(/\n/g, ' | ')}`);
      if (t1.includes(old) && !nw.includes(old)) return fail('старый текст остался');
      if (!horiz || others.length) return fail(`задеты соседи: ${others.join(', ')}`);
      return JSON.stringify(r[0]);
    });
  }
}

test('Повёрнутая строка: буквы на одной прямой под тем же углом', () => {
  const d = build(0);
  P.replaceInLine(d, 0, 'тридцать', 'тридцать пять', { fallbackFonts: FB });
  const page = d.loadPage(0);
  const pts = [];
  page.toStructuredText('').walk({
    beginLine() {}, onChar(c, o) { pts.push({ c, x: o[0], y: o[1] }); },
  });
  const line = pts.filter((p) => p.y > 300 && p.y < 450 && p.x > 110 && p.x < 400);
  // угол между первой и последней буквой
  const a = line[0], b = line.at(-1);
  const ang = Math.atan2(-(b.y - a.y), b.x - a.x) * 180 / Math.PI;
  return Math.abs(ang - 30) < 1 ? `угол ${ang.toFixed(2)}°, букв ${line.length}` : fail(`угол ${ang.toFixed(2)}°`);
});

test('Абзац под 90°: длинная вставка перетекает на следующие строки', () => {
  const d = build(0);
  const r = P.replaceInLine(d, 0, 'проверяем', 'внимательно проверяем', { fallbackFonts: FB });
  shot(d, 'rot-para');
  const t = P.pageText(reopen(d), 0).replace(/\s+/g, ' ');
  if (!r.length || r[0].overflow || r[0].unsupported) return fail(JSON.stringify(r));
  return t.includes('внимательно') && t.includes('перенос') && t.includes('Первая строка') ? JSON.stringify(r[0]) : fail(t);
});

test('wordAt по повёрнутому слову: находит его и даёт угол', () => {
  const d = build(0);
  const page = d.loadPage(0);
  const q = page.search('тридцать', {})[0][0];
  const cx = (q[0] + q[2] + q[4] + q[6]) / 4, cy = (q[1] + q[3] + q[5] + q[7]) / 4;
  const w = P.wordAt(d, 0, cx, cy);
  if (!w || w.rotated) return fail(JSON.stringify(w));
  const r = P.replaceInLine(d, 0, w.text, 'сорок', { fallbackFonts: FB, target: { x: w.x, y: w.y } });
  return w.text === 'тридцать' && Math.abs(w.angle - 30) < 0.5 && P.pageText(d, 0).includes('углом сорок') ? `угол ${w.angle}` : fail(JSON.stringify({ w, r }));
});

test('Undo возвращает повёрнутый текст', () => {
  const d = build(0);
  const t0 = P.pageText(d, 0);
  P.replaceInLine(d, 0, 'сорок', 'шестьдесят', { fallbackFonts: FB });
  P.undo(d);
  return P.pageText(d, 0) === t0 ? 'ок' : fail('текст не совпал');
});

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}  — ${r.note}`);
console.log(`Итого: ${results.filter((r) => r.ok).length}/${results.length}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
