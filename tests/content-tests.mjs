// Точечная правка потока: разбор, перемещение/удаление одного пути, перемещение текста, порядок чтения.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as mupdf from 'mupdf';
import * as P from '../src/core/pdfops.js';
import * as CS from '../src/core/content.js';
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const FB = { serif: { regular: fs.readFileSync(FD + 'LiberationSerif-Regular.ttf') }, sans: { regular: fs.readFileSync(FD + 'LiberationSans-Regular.ttf') } };
fs.mkdirSync('out', { recursive: true });
const results = [];
const fail = (m) => ({ fail: m });
const test = (name, fn) => { try { const r = fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: 'исключение: ' + e.message.slice(0, 200) }); } };
const shot = (d, name) => fs.writeFileSync(`out/${name}.png`, P.renderPage(d, 0, 1.3));
const reopen = (d) => P.open(P.save(d));
const near = (a, b, t = 0.6) => a.every((v, k) => Math.abs(v - b[k]) < t);

/** PDF из потока; forms — {Name: поток формы}. */
function build(ops, forms = {}) {
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fd = doc.newDictionary(); fd.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica'))); res.put('Font', fd);
  const xo = doc.newDictionary();
  for (const [n, src] of Object.entries(forms)) {
    const d = doc.newDictionary();
    d.put('Type', doc.newName('XObject')); d.put('Subtype', doc.newName('Form'));
    const bb = doc.newArray(); for (const v of [0, 0, 100, 100]) bb.push(v); d.put('BBox', bb);
    xo.put(n, doc.addStream(src, d));
  }
  res.put('XObject', xo);
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, ops));
  return P.open(doc.saveToBuffer('').asUint8Array().slice());
}
const paths = (d) => P.listObjects(d, 0).filter((o) => o.type === 'path');
const chars = (d) => {
  const out = [];
  d.loadPage(0).toStructuredText('').walk({ onChar(c, o) { out.push({ c, x: o[0], y: o[1] }); } });
  return out;
};

// ---------- разбор ----------
test('Разбор: строки с экранированием, скобки, hex, массивы, комментарии, встроенная картинка', () => {
  const src = 'BT % комментарий (не строка\n(a\\(b\\)c \\101\\\n(nested)) Tj [<4142> -250 (C)] TJ ET BI /W 2 /H 1 /BPC 8 /CS /G ID \x00EI\x01 EI q 1 0 0 1 5 5 cm Q';
  const ops = CS.parseOps(src);
  const names = ops.map((o) => o.op).join(' ');
  const s1 = String.fromCharCode(...ops[1].args[0].str);
  const tj = ops[2].args[0];
  if (names !== 'BT Tj TJ ET BI q cm Q') return fail(names);
  if (s1 !== 'a(b)c A(nested)') return fail(JSON.stringify(s1));
  if (String.fromCharCode(...tj[0].str) !== 'AB' || tj[1] !== -250) return fail(JSON.stringify(tj));
  return names;
});

// ---------- пути ----------
const PATHS = 'q 2 0 0 2 0 0 cm 1 0 0 rg 50 300 40 20 re f Q 0 0 1 RG 3 w 100 100 m 200 150 l S 0 1 0 rg 60 600 100 100 re f 0 0 0 rg 90 630 20 20 re f';
test('Сдвиг пути под масштабирующей матрицей', () => {
  const d = build(PATHS);
  const before = paths(d);
  const red = before.find((p) => near(p.bbox, [100, 842 - 640, 180, 842 - 600], 1));
  if (!red) return fail('нет красного: ' + JSON.stringify(before.map((p) => p.bbox)));
  P.movePath(d, 0, red, 30, -40);
  const after = paths(reopen(d));
  const moved = after.find((p) => near(p.bbox, [130, 842 - 680, 210, 842 - 640], 1));
  const others = before.filter((p) => p !== red).every((p) => after.some((q) => near(q.bbox, p.bbox)));
  shot(d, 'path-move');
  return moved && others && after.length === before.length ? 'ок' : fail(JSON.stringify(after.map((p) => p.bbox.map(Math.round))));
});
test('Сдвиг линии (обводка)', () => {
  const d = build(PATHS);
  const line = paths(d).find((p) => p.stroke);
  P.movePath(d, 0, line, -20, 10);
  const l2 = paths(reopen(d)).find((p) => p.stroke);
  return near(l2.bbox, line.bbox.map((v, k) => v + (k % 2 ? 10 : -20)), 1) ? 'ок' : fail(JSON.stringify([line.bbox, l2.bbox]));
});
test('Удаление одного пути: вложенный в его рамку соседний путь остаётся', () => {
  const d = build(PATHS);
  const big = paths(d).find((p) => near(p.bbox, [60, 842 - 700, 160, 842 - 600], 1));
  P.deletePath(d, 0, big);
  const after = paths(reopen(d));
  const small = after.some((p) => near(p.bbox, [90, 842 - 650, 110, 842 - 630], 1));
  const gone = !after.some((p) => near(p.bbox, big.bbox, 1));
  return small && gone && after.length === 3 ? 'ок' : fail(JSON.stringify(after.map((p) => p.bbox.map(Math.round))));
});
test('Путь внутри формы, использованной дважды: двигается только один экземпляр', () => {
  const d = build('q 1 0 0 1 100 100 cm /Fm Do Q q 1 0 0 1 300 100 cm /Fm Do Q', { Fm: '0 0 1 rg 10 10 30 30 re f' });
  const ps = paths(d);
  if (ps.length !== 2) return fail('путей ' + ps.length);
  const left = ps.sort((a, b) => a.bbox[0] - b.bbox[0])[0];
  P.movePath(d, 0, left, 0, -200);
  const after = paths(reopen(d)).sort((a, b) => a.bbox[0] - b.bbox[0]);
  const ok = near(after[0].bbox, left.bbox.map((v, k) => v + (k % 2 ? -200 : 0)), 1) && near(after[1].bbox, ps[1].bbox, 1);
  return ok ? 'ок' : fail(JSON.stringify(after.map((p) => p.bbox.map(Math.round))));
});
test('Путь-обтравка: перемещение честно отклоняется', () => {
  const d = build('q 50 50 200 200 re W f 0 0 1 rg 60 60 50 50 re f Q');
  const ps = paths(d);
  const clipPainted = ps.find((p) => near(p.bbox, [50, 842 - 250, 250, 842 - 50], 1));
  try { P.movePath(d, 0, clipPainted, 10, 10); } catch (e) { return /обтравк/.test(e.message) ? 'отклонено' : fail(e.message); }
  return fail('не отклонено');
});
test('Undo после сдвига пути', () => {
  const d = build(PATHS);
  const b0 = JSON.stringify(paths(d).map((p) => p.bbox.map(Math.round)));
  P.movePath(d, 0, paths(d)[0], 50, 50);
  P.undo(d);
  return JSON.stringify(paths(d).map((p) => p.bbox.map(Math.round))) === b0 ? 'ок' : fail('не совпало');
});

// ---------- перемещение текста ----------
test('Перемещение строки текста: буквы сдвинуты, соседняя строка на месте', () => {
  const d = build('BT /F1 14 Tf 50 700 Td (First line here) Tj 0 -30 Td 2 Tc (Second spaced) Tj ET');
  const c0 = chars(d);
  const first = c0.filter((c) => c.y < 150);
  const r = [first[0].x - 1, first[0].y - 14, first.at(-1).x + 10, first[0].y + 2];
  P.moveText(d, 0, r, 100, 200);
  const c1 = chars(reopen(d));
  shot(d, 'text-move');
  const moved = c1.filter((c) => c.y > 300);
  const second = c1.filter((c) => c.y > 160 && c.y < 200);
  const okMove = moved.map((c) => c.c).join('') === first.map((c) => c.c).join('') && moved.every((c, k) => Math.abs(c.x - first[k].x - 100) < 0.3 && Math.abs(c.y - first[k].y - 200) < 0.3);
  const okSecond = JSON.stringify(second.map((c) => [c.c, c.x.toFixed(1)])) === JSON.stringify(c0.filter((c) => c.y > 160 && c.y < 200).map((c) => [c.c, c.x.toFixed(1)]));
  return okMove && okSecond ? 'ок' : fail(JSON.stringify({ moved: moved.map((c) => c.c).join(''), okMove, okSecond }));
});
test('Перемещение повёрнутой строки', () => {
  const d = build('BT /F1 14 Tf 0.866 0.5 -0.5 0.866 100 400 Tm (Tilted text) Tj ET');
  const c0 = chars(d);
  const xs = c0.map((c) => c.x), ys = c0.map((c) => c.y);
  P.moveText(d, 0, [Math.min(...xs) - 5, Math.min(...ys) - 20, Math.max(...xs) + 10, Math.max(...ys) + 5], 50, 0);
  const c1 = chars(reopen(d));
  return c1.length === c0.length && c1.every((c, k) => Math.abs(c.x - c0[k].x - 50) < 0.3 && Math.abs(c.y - c0[k].y) < 0.3) ? 'ок' : fail(JSON.stringify(c1.slice(0, 3)));
});

// ---------- порядок чтения ----------
test('Порядок чтения: правка в середине страницы остаётся в середине текста', () => {
  const d = build('BT /F1 12 Tf 50 700 Td (Alpha line) Tj 0 -20 Td (Beta line) Tj 0 -20 Td (Gamma line) Tj ET');
  P.replaceInLine(d, 0, 'Beta', 'Betamax', { fallbackFonts: FB });
  const t = P.pageText(reopen(d), 0).replace(/\s+/g, ' ').trim();
  return t === 'Alpha line Betamax line Gamma line' ? t : fail(t);
});
test('Порядок чтения: строка без позиционирования после правки остаётся на месте', () => {
  // «World» рисуется сразу за «Hello » без Td — его положение зависит от текущей матрицы текста
  const d = build('BT /F1 12 Tf 50 700 Td (Hello ) Tj (World) Tj 0 -20 Td (Next) Tj ET');
  const before = chars(d).filter((c) => Math.abs(c.y - 142) < 2);
  const r = P.replaceInLine(d, 0, 'Next', 'Following', { fallbackFonts: FB });
  const after = chars(reopen(d));
  const w = after.filter((c) => Math.abs(c.y - 142) < 2);
  const t = P.pageText(reopen(d), 0).replace(/\s+/g, ' ').trim();
  return t === 'Hello World Following' && JSON.stringify(w.map((c) => c.x.toFixed(2))) === JSON.stringify(before.map((c) => c.x.toFixed(2))) ? JSON.stringify(r[0]) : fail(t);
});
test('Порядок чтения: правка первого слова, за ним в том же Tj-потоке идёт текст без Td', () => {
  const d = build('BT /F1 12 Tf 50 700 Td (Hello ) Tj (World) Tj ET');
  const before = chars(d).filter((c) => c.c === 'W')[0];
  P.replaceInLine(d, 0, 'Hello', 'Hi', { fallbackFonts: FB });
  const t = P.pageText(reopen(d), 0).replace(/\s+/g, ' ').trim();
  const w = chars(reopen(d)).filter((c) => c.c === 'W')[0];
  return t.startsWith('Hi') && t.includes('World') && w ? `${t} (W: ${before.x.toFixed(1)} → ${w.x.toFixed(1)})` : fail(t);
});
test('Порядок чтения: ячейки в одном TJ, сдвинутая метка — правая ячейка на месте', () => {
  const d = build('BT /F1 12 Tf 50 700 Td (Intro ) Tj [(Left) -20000 (Right)] TJ (Tail) Tj 0 -20 Td (Below) Tj ET');
  const keep = (cs) => cs.filter((c) => c.x > 200 && Math.abs(c.y - 142) < 2).map((c) => c.c + c.x.toFixed(2)).join(' ');
  const b = keep(chars(d));
  const r = P.replaceInLine(d, 0, 'Left', 'Leftmost', { fallbackFonts: FB });
  const a = keep(chars(reopen(d)));
  const t = P.pageText(reopen(d), 0).replace(/\s+/g, ' ').trim();
  return a === b && t.includes('Leftmost') && t.includes('Below') ? `${JSON.stringify(r[0])} | ${t}` : fail(`${b} → ${a} | ${t}`);
});
test('Порядок чтения: абзац с переносами — текст по порядку', () => {
  const d = P.open(fs.readFileSync('hyph.pdf'));
  P.replaceInLine(d, 0, 'совершенствования', 'улучшения порядка', { fallbackFonts: FB });
  const t = P.pageText(reopen(d), 0).replace(/(\p{L})[-­] *\n/gu, '$1').replace(/\s+/g, ' ').trim();
  return /относительно улучшения порядка законодательства и утвердила/.test(t) ? 'ок' : fail(t);
});
test('Заменить всё: новый текст содержит старый + перенос абзаца — замена ровно одна', () => {
  const d = P.open(fs.readFileSync('hyph.pdf'));
  const r = P.replaceInLine(d, 0, 'комиссия', 'комиссия комиссия', { fallbackFonts: FB });
  const t = P.pageText(reopen(d), 0).replace(/(\p{L})[-\u00AD] *\n/gu, '$1').replace(/\s+/g, ' ');
  const n = (t.match(/комиссия/g) || []).length;
  return n === 2 && r.length === 1 ? `замен ${r.length}` : fail(`вхождений ${n}, замен ${r.length}`);
});
test('Переносы: склейка и новая разбивка по слогам', () => {
  const d = P.open(fs.readFileSync('hyph.pdf'));
  const r = P.replaceInLine(d, 0, 'комиссия', 'комиссия по вопросам', { fallbackFonts: FB });
  const raw = P.pageText(reopen(d), 0);
  const t = raw.replace(/(\p{L})[-­] *\n/gu, '$1').replace(/\s+/g, ' ').trim();
  shot(d, 'hyph-reflow');
  // нет «висящих» переносов посреди строки
  const mid = /\p{L}[-­] \p{L}/u.test(raw.replace(/\n/g, '¶'));
  return r[0].reflowed && t.includes('комиссия по вопросам рассмотрела предложения относительно совершенствования законодательства') && !mid ? JSON.stringify(r[0]) : fail(JSON.stringify(r[0]) + ' ' + t);
});

test('Общий поток содержимого у двух страниц: правка первой не меняет вторую', () => {
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary(); const fd = doc.newDictionary(); fd.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica'))); res.put('Font', fd);
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'BT /F1 12 Tf 50 700 Td (Shared Alpha line) Tj 0 -20 Td (Beta) Tj ET'));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'q Q'));
  const c = doc.findPage(0).get('Contents');
  doc.findPage(1).put('Contents', c); // вторая страница ссылается на тот же поток
  const d = P.open(doc.saveToBuffer('').asUint8Array().slice());
  P.replaceInLine(d, 0, 'Alpha', 'Gamma', { fallbackFonts: FB });
  const t0 = P.pageText(d, 0), t1 = P.pageText(d, 1);
  return t0.includes('Gamma') && t1.includes('Alpha') && !t1.includes('Gamma') ? 'ок' : fail(`${t0} | ${t1}`);
});

// ---------- сохранение ----------
test('Сохранение после правок: ни одна картинка не теряет данные (ошибка MuPDF при перенумерации)', () => {
  const files = [...fs.readdirSync('.').filter((f) => f.endsWith('.pdf')), ...(process.env.BOOK ? [process.env.BOOK] : [])];
  const bad = [];
  let checked = 0;
  for (const f of files) {
    let d; try { d = P.open(fs.readFileSync(f)); } catch { continue; }
    const n = Math.min(d.countPages(), 6);
    for (let i = 0; i < n; i++) {
      const w = (P.pageText(d, i).match(/\p{L}{4,}/u) || [])[0];
      if (w) try { P.replaceInLine(d, i, w, w, { fallbackFonts: FB, once: true }); } catch { /* */ }
      if (P.listObjects(d, i).some((o) => o.type === 'image')) try { P.moveImage(d, i, P.listObjects(d, i).find((o) => o.type === 'image'), 1, 1); } catch { /* */ }
    }
    const s = Buffer.from(P.save(d)).toString('latin1');
    const lost = [...s.matchAll(/(\d+) 0 obj\s*<<\/Type\/XObject\/Subtype\/Image[^]*?>>\s*(stream|endobj)/g)].filter((x) => x[2] === 'endobj').length;
    checked++;
    if (lost) bad.push(`${f}: ${lost}`);
  }
  return bad.length ? fail(bad.join(', ')) : `файлов ${checked}`;
});

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}  — ${r.note}`);
console.log(`Итого: ${results.filter((r) => r.ok).length}/${results.length}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
