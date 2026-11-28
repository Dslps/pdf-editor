// Каждый PDF из всех наборов открывается тем же путём, что и в редакторе (open + pageInfo + docFlags + рендер).
// Запуск: node tests/open-all.mjs [доп. папки с PDF]
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/core/pdfops.js';
const dirs = [fileURLToPath(new URL('./corpus/', import.meta.url)), ...process.argv.slice(2)];
let ok = 0, n = 0;
for (const dir of dirs) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.pdf'))) {
  n++;
  const file = path.join(dir, f);
  try {
    const d = P.open(fs.readFileSync(file));
    if (d.needsPassword()) { console.log(`OK   ${f}: нужен пароль`); ok++; continue; }
    const info = P.pageInfo(d), flags = P.docFlags(d);
    P.renderImageData(d, 0, 0.3);
    P.listObjects(d, 0); P.listWidgets(d, 0); P.listAnnotations(d, 0); P.pageText(d, 0);
    console.log(`OK   ${f}: ${info.pages.length} стр., ${JSON.stringify(flags)}`); ok++;
  } catch (e) { console.log(`FAIL ${f}: ${e.message}`); }
}
console.log(`\nИтого: ${ok}/${n}`);
