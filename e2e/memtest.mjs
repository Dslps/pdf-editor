// Проверка утечек памяти WASM на горячих путях. Запуск: node e2e/memtest.mjs
globalThis.$libmupdf_wasm_Module = {};
const M = globalThis.$libmupdf_wasm_Module;
const P = await import('../src/core/pdfops.js');
const fs = await import('node:fs');
const heap = () => Math.round(M.HEAPU8.length / 1048576);
// нужен большой PDF (страница 20 со словом «бумаги» — как в книге из исходных проверок); в репозиторий он не входит
const { fileURLToPath } = await import('node:url');
const BOOK = process.env.BOOK || fileURLToPath(new URL('../../book/book.pdf', import.meta.url));
if (!fs.existsSync(BOOK)) {
  console.log(`Проверка памяти пропущена: нет файла книги ${BOOK}. Укажите: BOOK=путь/к/книге.pdf node e2e/memtest.mjs`);
  process.exit(0);
}
const d = P.open(fs.readFileSync(BOOK));
const SERIF = fs.readFileSync(new URL('../public/fonts/LiberationSerif-Regular.ttf', import.meta.url));
const rows = [];
function measure(name, n, fn, warm = 50) {
  for (let k = 0; k < warm; k++) fn(k); // прогрев кэшей (у MuPDF есть свой кэш ограниченного размера)
  const a = heap();
  for (let k = 0; k < n; k++) fn(k);
  const b = heap();
  rows.push({ name, n, before: a, after: b, ok: b - a <= 8 });
}
measure('hitTest', 3000, (k) => P.hitTest(d, k % 251, 300, 300));
measure('wordAt', 1500, (k) => P.wordAt(d, k % 251, 300, 300));
measure('selectText', 1500, (k) => P.selectText(d, k % 251, [80, 200], [500, 260]));
measure('listAnnotations/Widgets', 3000, (k) => { P.listAnnotations(d, k % 251); P.listWidgets(d, k % 251); });
measure('pageText', 1500, (k) => P.pageText(d, k % 251));
measure('render 1.5x', 1000, (k) => P.renderImageData(d, k % 251, 1.5), 600);
measure('replaceInLine+undo', 300, (k) => { P.replaceInLine(d, 20, 'бумаги', 'газеты', { fallbackFont: SERIF }); d.undo(); });
measure('moveText+undo', 300, (k) => { P.moveText(d, 20, [40, 40, 560, 200], 5, 5); d.undo(); });
{
  // страница с векторной графикой для movePath
  const mupdf = await import('mupdf');
  const g = new mupdf.PDFDocument();
  g.insertPage(-1, g.addPage([0, 0, 595, 842], 0, g.newDictionary(), '1 0 0 rg 60 600 120 80 re f 0 0 1 RG 4 w 300 650 m 500 600 l S'));
  const gd = P.open(g.saveToBuffer('').asUint8Array().slice());
  measure('movePath+undo', 300, () => { const o = P.listObjects(gd, 0).find((x) => x.type === 'path'); P.movePath(gd, 0, o, 3, 3); gd.undo(); });
}
measure('deleteInRect+undo', 300, (k) => { P.deleteInRect(d, 16, [40, 40, 560, 300], { text: true, images: true, paths: true }); d.undo(); });
for (const r of rows) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name.padEnd(26)} x${r.n}: ${r.before} → ${r.after} МБ`);
console.log(`\nИтого: ${rows.filter((r) => r.ok).length}/${rows.length}`);
