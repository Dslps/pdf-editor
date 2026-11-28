// Матрица «операция A → undo → операция B» для всех операций редактора.
// MuPDF не откатывает свои внутренние таблицы при undo, поэтому этот класс ошибок легко пропустить.
// Запуск: node e2e/after-undo.mjs
import fs from 'node:fs';
import * as P from '../src/core/pdfops.js';

const here = (f) => new URL(f, import.meta.url);
const F = fs.readFileSync(here('../public/fonts/DejaVuSans.ttf'));
const S = fs.readFileSync(here('../public/fonts/LiberationSerif-Regular.ttf'));
const PNG = fs.readFileSync(here('../tests/corpus/img.png'));
const SRC = fs.readFileSync(here('../tests/corpus/contract.pdf'));

const imgs = (r, i = 0) => P.listObjects(r, i).filter((o) => o.type === 'image').length;
const rot = (r, i) => { const v = r.findPage(i).getInheritable('Rotate'); return v.isNull() ? 0 : v.asNumber(); };
const ops = {
  insertText: [(d) => P.insertText(d, 0, { x: 300, y: 300, text: 'Метка', size: 14, fontData: F }), (r) => P.pageText(r, 0).includes('Метка')],
  insertImage: [(d) => P.insertImage(d, 0, [300, 300, 400, 400], PNG), (r) => imgs(r) === 2],
  moveImage: [(d) => P.moveImage(d, 0, P.listObjects(d, 0).find((o) => o.type === 'image'), 0, 300), (r) => P.listObjects(r, 0).find((o) => o.type === 'image')?.bbox[1] > 450],
  annotation: [(d) => P.addAnnotation(d, 0, 'Square', { rect: [10, 10, 90, 90], color: [1, 0, 0] }), (r) => P.listAnnotations(r, 0).length === 1],
  freetext: [(d) => P.addAnnotation(d, 0, 'FreeText', { rect: [10, 100, 200, 130], contents: 'Надпись', font: 'Helv', size: 12, color: [0, 0, 1] }), (r) => P.listAnnotations(r, 0).some((a) => a.contents === 'Надпись')],
  deleteInRect: [(d) => P.deleteInRect(d, 0, [0, 0, 600, 120], { text: true }), (r) => !P.pageText(r, 0).includes('Страница 1')],
  replace: [(d) => P.replaceInLine(d, 0, '125 000', '9', { fallbackFont: S }), (r) => P.pageText(r, 0).includes('Сумма: 9 манат')],
  replaceFallback: [(d) => P.replaceInLine(d, 0, '125 000', 'Ω', { fallbackFont: S }), (r) => P.pageText(r, 0).includes('Сумма: Ω манат')],
  setWidget: [(d) => P.setWidgetValue(d, 0, 0, 'Новое'), (r) => P.listWidgets(r, 0)[0]?.value === 'Новое'],
  flatten: [(d) => P.flatten(d), (r) => P.listWidgets(r, 0).length === 0 && P.pageText(r, 0).includes('Иванов')], // поле впечатано в страницу
  deletePages: [(d) => P.deletePages(d, [1]), (r) => r.countPages() === 3],
  reorder: [(d) => P.reorderPages(d, [3, 2, 1, 0]), (r) => P.pageText(r, 0).startsWith('Страница 4')],
  rotate: [(d) => P.rotatePages(d, [1], 90), (r) => rot(r, 1) === 90],
  insertBlank: [(d) => P.insertBlankPage(d, 1), (r) => r.countPages() === 5 && P.pageText(r, 1).trim() === ''],
  duplicate: [(d) => P.duplicatePage(d, 0), (r) => r.countPages() === 5],
  insertPdf: [(d) => P.insertFromPdf(d, SRC, -1, [2]), (r) => r.countPages() === 5 && P.pageText(r, 4).startsWith('Страница 3')],
};

let ok = 0, n = 0;
for (const [a, [fa]] of Object.entries(ops)) {
  for (const [b, [fb, check]] of Object.entries(ops)) {
    n++;
    try {
      const d = P.open(SRC);
      fa(d); P.undo(d); fb(d);
      const live = check(d);
      const saved = check(P.open(P.save(d)));
      // после redo всё тоже должно быть на месте
      P.undo(d); P.redo(d);
      const again = check(d);
      if (live && saved && again) ok++;
      else console.log(`FAIL ${a} → undo → ${b}: в памяти ${live}, после сохранения ${saved}, после undo+redo ${again}`);
    } catch (e) {
      console.log(`FAIL ${a} → undo → ${b}: ${e.message}`);
    }
  }
}
console.log(`\nИтого: ${ok}/${n}`);
