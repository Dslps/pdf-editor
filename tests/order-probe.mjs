// Диагностика: в каком проценте правок новый текст встаёт в поток на место старого.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as P from '../src/core/pdfops.js';
const dir = fileURLToPath(new URL('./corpus/', import.meta.url));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const FB = { serif: { regular: fs.readFileSync(FD + 'LiberationSerif-Regular.ttf') }, sans: { regular: fs.readFileSync(FD + 'LiberationSans-Regular.ttf') } };
const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.pdf')).map((f) => dir + f), ...(process.env.BOOK ? [process.env.BOOK] : [])];
let tot = 0, inPl = 0;
for (const f of files) {
  let d; try { d = P.open(fs.readFileSync(f)); } catch { continue; }
  if (d.needsPassword?.()) continue;
  const pages = Math.min(P.pageInfo ? d.countPages() : 1, 3);
  let n = 0, ok = 0;
  for (let i = 0; i < pages; i++) {
    const words = [...new Set(P.pageText(d, i).split(/\s+/).filter((w) => /^\p{L}{4,}$/u.test(w)))].slice(0, 6);
    for (const w of words) {
      try {
        const r = P.replaceInLine(d, i, w, w.toUpperCase(), { fallbackFonts: FB, once: true });
        if (r[0] && !r[0].unsupported && !r[0].overflow) { n++; if (r[0].inPlace) ok++; }
      } catch { /* */ }
    }
  }
  tot += n; inPl += ok;
  console.log(`${f.split('/').pop().padEnd(22)} правок ${n}, на месте ${ok}`);
}
console.log(`Итого на месте: ${inPl}/${tot}`);
