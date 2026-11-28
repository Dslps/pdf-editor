import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as mupdf from 'mupdf';
import * as P from '../src/core/pdfops.js';
const here = (f) => new URL(f, import.meta.url);
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const SERIF = fs.readFileSync(here('../public/fonts/LiberationSerif-Regular.ttf'));
const SANS = fs.readFileSync(here('../public/fonts/DejaVuSans.ttf'));
const CONTRACT = fs.readFileSync('contract.pdf');
const results = [];
const test = (name, fn) => { try { const r = fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: e.message.slice(0, 160) }); } };
const fail = (m) => ({ fail: m });
const count = (d, s) => { let n = 0; for (let i = 0; i < d.countPages(); i++) n += d.loadPage(i).search(s, {}).length; return n; };

// --- PDF с унаследованными ресурсами (Resources у узла Pages, не у страницы) ---
const inh = (() => {
  const d = new mupdf.PDFDocument(CONTRACT);
  const root = d.getTrailer().get('Root').get('Pages');
  // общие ресурсы всех страниц — у узла Pages, у самих страниц своих нет
  const res = d.newDictionary();
  for (let i = 0; i < d.countPages(); i++) {
    d.findPage(i).get('Resources').forEach((sub, kind) => {
      if (!sub.isDictionary()) { res.put(kind, sub); return; }
      let dst = res.get(kind); if (dst.isNull()) { dst = d.newDictionary(); res.put(kind, dst); }
      sub.forEach((v, k) => dst.put(k, v));
    });
  }
  root.put('Resources', res);
  for (let i = 0; i < d.countPages(); i++) d.findPage(i).delete('Resources');
  return d.saveToBuffer('').asUint8Array().slice();
})();

test('Унаследованные ресурсы: вставка текста не ломает страницу', () => {
  const d = P.open(inh);
  const before = P.pageText(d, 0);
  P.insertText(d, 0, { x: 300, y: 300, text: 'Новое', size: 12, fontData: SANS });
  const after = P.pageText(d, 0);
  const objs = P.listObjects(d, 0).filter((o) => o.type === 'image').length;
  return after.includes('Новое') && after.includes('Сумма: 125 000') && objs === 1 ? 'ок' : fail(`текст пропал? картинок ${objs}`);
});
test('Унаследованные ресурсы: замена текста и картинка', () => {
  const d = P.open(inh);
  P.insertImage(d, 0, [10, 10, 60, 60], fs.readFileSync('img.png'));
  const r = P.replaceInLine(d, 0, '125 000', '1', { fallbackFont: SERIF });
  const t = P.pageText(d, 0);
  return r.length && t.includes('Сумма: 1 манат') && t.includes('Договор') && P.listObjects(d, 0).filter((o) => o.type === 'image').length === 2;
});
test('Унаследованные ресурсы: остальные страницы не задеты', () => {
  const d = P.open(inh);
  P.insertText(d, 0, { x: 300, y: 300, text: 'Новое', size: 12, fontData: SANS });
  return [1, 2, 3].every((i) => P.pageText(d, i).includes('Договор') && P.listObjects(d, i).some((o) => o.type === 'image'));
});

// --- «Заменить все», где новое содержит старое ---
test('Заменить все: «Страница» → «Страница №» (новое содержит старое)', () => {
  const d = P.open(CONTRACT);
  const n0 = count(d, 'Страница');
  let rep = 0; for (let i = 0; i < d.countPages(); i++) rep += P.replaceInLine(d, i, 'Страница', 'Страница №', { fallbackFont: SERIF }).length;
  const t = P.pageText(d, 0);
  return rep === n0 && count(d, 'Страница №') === n0 && !t.includes('№ №') ? `замен ${rep}` : fail(`замен ${rep} из ${n0}, текст: ${t.split('\n')[0]}`);
});
test('Заменить все: два вхождения в одной строке', () => {
  const d = P.open(CONTRACT);
  const r = P.replaceInLine(d, 0, 'о', 'оо', { fallbackFont: SERIF });
  const line = P.pageText(d, 0).split('\n').find((l) => l.startsWith('Дооговоор'));
  return line ? `${r.length} замен, «${line.trim()}»` : fail(P.pageText(d, 0).split('\n')[1]);
});

// --- поиск без учёта регистра ---
test('Поиск по-русски без учёта регистра', () => {
  const d = P.open(CONTRACT);
  const a = d.loadPage(0).search('сумма', 'ignore-case').length, b = d.loadPage(0).search('СУММА', 'ignore-case').length;
  return a === 1 && b === 1 ? 'ок' : fail(`сумма=${a}, СУММА=${b}`);
});
test('Заменить все без учёта регистра', () => {
  const d = P.open(CONTRACT);
  let n = 0; for (let i = 0; i < 4; i++) n += P.replaceInLine(d, i, 'страница', 'Лист', { fallbackFont: SERIF, ignoreCase: true }).length;
  let m = 0; for (let i = 0; i < 4; i++) m += P.replaceInLine(d, i, 'договор', 'X', { fallbackFont: SERIF }).length; // с учётом регистра: «Договор» не трогаем
  return n === 4 && m === 0 && P.pageText(d, 0).includes('Лист 1') ? 'ок' : fail(`n=${n} m=${m}`);
});

// --- аннотации на повёрнутой странице ---
for (const rot of [90, 270]) {
  test(`Поворот ${rot}°: маркер ложится на выделенный текст`, () => {
    const d = P.open(CONTRACT); P.rotatePage(d, 0, rot);
    const q = d.loadPage(0).search('Договор', {})[0];
    P.addAnnotation(d, 0, 'Highlight', { quads: q, color: [1, 1, 0], opacity: 0.5 });
    const a = P.listAnnotations(d, 0)[0];
    const xs = q.flatMap((v) => [v[0], v[2], v[4], v[6]]), ys = q.flatMap((v) => [v[1], v[3], v[5], v[7]]);
    const want = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    return want.every((v, k) => Math.abs(v - a.rect[k]) < 6) ? 'ок (MuPDF добавляет ~4pt полей)' : fail(`ожидали ${want.map(Math.round)}, есть ${a.rect.map(Math.round)}`);
  });
  test(`Поворот ${rot}°: карандаш там, где рисовали`, () => {
    const d = P.open(CONTRACT); P.rotatePage(d, 0, rot);
    P.addAnnotation(d, 0, 'Ink', { ink: [[[100, 100], [200, 150], [300, 120]]], color: [1, 0, 0] });
    const a = P.listAnnotations(d, 0)[0];
    return a.rect[0] < 101 && a.rect[0] > 90 && a.rect[2] > 299 && a.rect[2] < 310 ? 'ок' : fail(`${a.rect.map(Math.round)}`);
  });
  test(`Поворот ${rot}°: надпись (FreeText) читается ровно`, () => {
    const d = P.open(CONTRACT); P.rotatePage(d, 0, rot);
    P.addAnnotation(d, 0, 'FreeText', { rect: [100, 100, 330, 130], contents: 'Ровная надпись', font: 'Helv', size: 14, color: [0, 0, 0] });
    fs.writeFileSync(`out/freetext-rot${rot}.png`, P.renderPage(d, 0, 0.8));
    // после «впечатать» текст попадает в содержимое: проверим, что строка горизонтальна на экране
    P.flatten(d);
    const st = JSON.parse(d.loadPage(0).toStructuredText('preserve-spans').asJSON());
    const l = st.blocks.flatMap((b) => b.lines ?? []).find((x) => x.text.includes('Ровная'));
    return l && l.bbox.w > l.bbox.h ? 'ок' : fail(l ? `строка вертикальная: ${JSON.stringify(l.bbox)}` : 'текст не найден');
  });
}

// --- LibreOffice: слово в середине абзаца с выключкой / без ---
test('LibreOffice: слово в середине абзаца', () => {
  const d = P.open(fs.readFileSync('lo.pdf'));
  const q = d.loadPage(0).search('Покупателю', {})[0][0];
  const w = P.wordAt(d, 0, (q[0] + q[2]) / 2, (q[1] + q[5]) / 2);
  const r = P.replaceInLine(d, 0, w.text, 'Заказчику', { fallbackFont: SERIF, target: { x: w.x, y: w.y } });
  fs.writeFileSync('out/lo-para.png', P.renderPage(d, 0, 1.2));
  return P.pageText(d, 0).includes('Заказчику товар') ? JSON.stringify(r[0]) : fail(JSON.stringify(r));
});
test('LibreOffice: ячейка таблицы', () => {
  const d = P.open(fs.readFileSync('lo.pdf'));
  const r = P.replaceInLine(d, 0, 'Ручки', 'Карандаши', { fallbackFont: SERIF });
  return P.pageText(d, 0).includes('Карандаши') ? JSON.stringify(r[0]) : fail(JSON.stringify(r));
});

// --- книга (calibre, Type0 с bfrange): регресс перекладки строки с выключкой ---
if (process.env.BOOK) test('Книга: замена с выключкой по ширине, исходный шрифт', () => {
  const d = P.open(fs.readFileSync(process.env.BOOK));
  const r = P.replaceInLine(d, 20, 'бумаги', 'документы', { fallbackFont: SERIF });
  const t = P.pageText(d, 20).replace(/\s+/g, ' ');
  return r[0]?.justified && !r[0].overflow && !r[0].unsupported && t.includes('документы, пробежала по ним') ? JSON.stringify(r[0]) : fail(JSON.stringify(r));
});

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}${r.note ? '  — ' + r.note : ''}`);
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
