// Необычные PDF: формы всех типов, OTF, Type3, повёрнутый/сжатый/разреженный текст, скан, права, подпись.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as mupdf from 'mupdf'; // тот же экземпляр, что у редактора (у MuPDF.js глобальная таблица устройств)
import * as P from '../src/core/pdfops.js';
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const fam = (n) => ({ regular: fs.readFileSync(FD + n + '-Regular.ttf'), bold: fs.readFileSync(FD + n + '-Bold.ttf'), italic: fs.readFileSync(FD + n + '-Italic.ttf'), boldItalic: fs.readFileSync(FD + n + '-BoldItalic.ttf') });
const FB = { serif: fam('LiberationSerif'), sans: fam('LiberationSans') };
const SANS = fs.readFileSync(FD + 'DejaVuSans.ttf');
fs.mkdirSync('out', { recursive: true });
const results = [];
const fail = (m) => ({ fail: m });
const test = (name, fn) => { try { const r = fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: 'исключение: ' + e.message.slice(0, 160) }); } };
const open = (f) => P.open(fs.readFileSync(f));
const reopen = (d) => P.open(P.save(d));
const center = (q) => [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4];
const shot = (d, name) => fs.writeFileSync(`out/${name}.png`, P.renderPage(d, 0, 1.6));

// ---------- формы ----------
test('Формы: все типы распознаны', () => {
  const w = P.listWidgets(open('forms.pdf'), 0).map((x) => `${x.name}:${x.type}`);
  return w.join(' ');
});
const byName = (d, n) => P.listWidgets(d, 0).find((w) => w.name === n || w.name.startsWith(n));
for (const [name, value, check] of [
  ['fio', 'Петров Пётр', (v) => v === 'Петров Пётр'],
  ['note', 'Строка один\nСтрока два ňäöüçşýž', (v) => v.includes('ňäöüçşýž')],
  ['city', 'Mary', (v) => v === 'Mary'],
  ['items', 'A3', (v) => v === 'A3'],
]) {
  test(`Формы: «${name}» = ${JSON.stringify(value).slice(0, 30)} и сохраняется`, () => {
    const d = open('forms.pdf');
    P.setWidgetValue(d, 0, byName(d, name).idx, value);
    const v = byName(reopen(d), name).value;
    return check(v) ? `«${v.replace('\n', '⏎')}»` : fail(`значение после сохранения: «${v}»`);
  });
}
test('Формы: галочка переключается', () => {
  const d = open('forms.pdf'); const w = byName(d, 'agree');
  const v0 = w.value; P.setWidgetValue(d, 0, w.idx, ''); const v1 = byName(reopen(d), 'agree').value;
  return v0 !== v1 ? `${v0} → ${v1}` : fail(`не изменилось: ${v0}`);
});
test('Формы: переключатель выбирает другой вариант', () => {
  const d = open('forms.pdf');
  const radios = P.listWidgets(d, 0).filter((w) => w.type === 'radiobutton');
  const before = radios.map((r) => r.value).join(',');
  P.setWidgetValue(d, 0, radios[2].idx, '');
  const after = P.listWidgets(reopen(d), 0).filter((w) => w.type === 'radiobutton').map((r) => r.value).join(',');
  shot(d, 'forms-after');
  return before !== after ? `${before} → ${after}` : fail(`не изменилось: ${before}`);
});
test('Формы: у выпадающих списков есть варианты (для выбора в интерфейсе)', () => {
  const w = byName(open('forms.pdf'), 'city');
  return Array.isArray(w.options) && w.options.join(',') === 'Ashgabat,Mary,Turkmenabat' ? w.options.join(', ') : fail(`options: ${JSON.stringify(w.options)}`);
});

// ---------- OTF (CFF) ----------
test('OTF/CFF шрифт: замена слова', () => {
  const d = open('otf.pdf');
  const q = d.loadPage(0).search('finance', {})[0][0];
  const r = P.replaceInLine(d, 0, 'finance', 'accounting', { fallbackFonts: FB, target: { x: center(q)[0], y: center(q)[1] } });
  shot(d, 'otf-after');
  return P.pageText(reopen(d), 0).includes('accounting department') ? JSON.stringify(r[0]) : fail(JSON.stringify(r));
});

// ---------- special: Type3, повёрнутый, сжатый, разреженный ----------
test('Type3: перестановка букв своим шрифтом', () => {
  const d = open('special.pdf');
  const r = P.replaceInLine(d, 0, 'ABC', 'CBA', { fallbackFonts: FB });
  shot(d, 'type3-cba');
  const t = P.pageText(reopen(d), 0);
  return t.includes('CBA') && !t.includes('ABC') && !r[0]?.unsupported ? JSON.stringify(r[0]) : fail(JSON.stringify(r) + ' | ' + t.slice(0, 80));
});
test('Type3: буквы, которых нет в шрифте, — запасным шрифтом', () => {
  const d = open('special.pdf');
  const r = P.replaceInLine(d, 0, 'ABC', 'XYZ', { fallbackFonts: FB });
  shot(d, 'type3-xyz');
  const t = P.pageText(reopen(d), 0);
  return t.includes('XYZ') && !r[0]?.unsupported ? JSON.stringify(r[0]) : fail(JSON.stringify(r) + ' | ' + t.slice(0, 80));
});
test('Строка обычным шрифтом на той же странице правится', () => {
  const d = open('special.pdf');
  const r = P.replaceInLine(d, 0, 'Normal', 'Usual', { fallbackFonts: FB });
  return P.pageText(d, 0).includes('Usual line') ? JSON.stringify(r[0]) : fail(JSON.stringify(r));
});
test('Повёрнутый текст: без порчи страницы', () => {
  const d = open('special.pdf'); const t0 = P.pageText(d, 0);
  const hits = d.loadPage(0).search('Повёрнутый', {});
  if (!hits.length) return 'поиск не находит повёрнутый текст';
  const c = center(hits[0][0]);
  const w = P.wordAt(d, 0, ...c);
  let r = [];
  if (w?.rotated) return P.pageText(d, 0) === t0 ? 'распознан как повёрнутый, правка не предлагается' : fail('страница изменилась');
  if (w) r = P.replaceInLine(d, 0, w.text, 'Наклонный', { fallbackFonts: FB, target: { x: w.x, y: w.y } });
  const t1 = P.pageText(d, 0);
  if (!r.length) return t0 === t1 ? `слово «${w?.text}» — замена не выполнена, страница цела` : fail('страница изменилась без отчёта');
  return t1.includes('Наклонный') ? `заменено: ${JSON.stringify(r[0])}` : fail(`отчёт ${JSON.stringify(r[0])}, но текста нет`);
});
for (const [label, word, nw] of [['сжатый Tz 70%', 'Сжатый текст', 'Узкий текст'], ['сжатый матрицей 80%', 'матрицей', 'масштабом'], ['разреженный (Tc)', 'Разреженный', 'Растянутый']]) {
  test(`Текст ${label}: замена не даёт наложения букв`, () => {
    const d = open('special.pdf');
    const q = d.loadPage(0).search(word, {})[0][0];
    const r = P.replaceInLine(d, 0, word, nw, { fallbackFonts: FB, target: { x: center(q)[0], y: center(q)[1] } });
    if (!r.length || r[0].overflow || r[0].unsupported) return fail(JSON.stringify(r));
    // наложение: рамки соседних букв строки не должны заметно пересекаться
    const page = d.loadPage(0);
    const chars = [];
    page.toStructuredText('').walk({ onChar(c, o, f, s, qq) { chars.push({ c, y: Math.round(o[1]), x0: Math.min(qq[0], qq[4]), x1: Math.max(qq[2], qq[6]) }); } });
    const line = chars.filter((c) => c.y === Math.round(center(q)[1] + 3) || Math.abs(c.y - center(q)[1]) < 6).sort((a, b) => a.x0 - b.x0);
    let worst = 0;
    for (let k = 1; k < line.length; k++) worst = Math.max(worst, line[k - 1].x1 - line[k].x0);
    shot(d, `special-${label.replace(/\W+/g, '_')}`);
    const txt = P.pageText(d, 0);
    return worst < 1.5 && txt.includes(nw) ? `перекрытие ≤ ${worst.toFixed(2)} pt` : fail(`перекрытие букв ${worst.toFixed(2)} pt; текст ${txt.includes(nw) ? 'есть' : 'нет'}`);
  });
}

// ---------- скан ----------
test('Скан: текста нет, картинка удаляется', () => {
  const d = open('scan.pdf');
  const w = P.wordAt(d, 0, 300, 400);
  const objs = P.listObjects(d, 0);
  if (process.env.DBG) console.log('DBG scan objs', JSON.stringify(objs.map((o) => o.type)), 'wordAt', JSON.stringify(w));
  const img = objs.find((o) => o.type === 'image');
  P.deleteInRect(d, 0, img.bbox, { images: true });
  return w === null && !P.listObjects(d, 0).some((o) => o.type === 'image') ? 'ок' : fail(`wordAt=${JSON.stringify(w)}`);
});

// ---------- запрет изменения ----------
test('PDF с запретом изменения: распознаётся', () => {
  const d = new mupdf.PDFDocument(fs.readFileSync('restricted.pdf'));
  const info = P.docFlags(d);
  return info.restricted ? JSON.stringify(info) : fail(JSON.stringify(info));
});
test('PDF с запретом изменения: правка сохраняется и файл открывается', () => {
  const d = open('restricted.pdf');
  P.insertText(d, 0, { x: 300, y: 300, text: 'Метка', size: 12, fontData: SANS });
  const r = reopen(d);
  return P.pageText(r, 0).includes('Метка') ? 'ок' : fail('правка потерялась');
});

// ---------- подпись ----------
test('Подписанный PDF: подпись распознаётся', () => {
  const info = P.docFlags(new mupdf.PDFDocument(fs.readFileSync('signed.pdf')));
  return info.signed ? JSON.stringify(info) : fail(JSON.stringify(info));
});
test('Обычный PDF: ни подписи, ни запрета', () => {
  const info = P.docFlags(new mupdf.PDFDocument(fs.readFileSync('forms.pdf')));
  return !info.signed && !info.restricted ? JSON.stringify(info) : fail(JSON.stringify(info));
});

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}${r.note ? '  — ' + r.note : ''}`);
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
