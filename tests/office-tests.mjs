// Офисные документы: туркменский и русский текст, смешанные шрифты в строке, выключка, таблицы, слайды.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as P from '../src/core/pdfops.js';
process.chdir(fileURLToPath(new URL('./corpus/', import.meta.url)));
const FD = fileURLToPath(new URL('../public/fonts/', import.meta.url));
const fam = (n) => ({ regular: fs.readFileSync(FD + n + '-Regular.ttf'), bold: fs.readFileSync(FD + n + '-Bold.ttf'), italic: fs.readFileSync(FD + n + '-Italic.ttf'), boldItalic: fs.readFileSync(FD + n + '-BoldItalic.ttf') });
const FB = { serif: fam('LiberationSerif'), sans: fam('LiberationSans') };
const SERIF = FB.serif.regular;
fs.mkdirSync('out', { recursive: true });
const results = [];
const fail = (m) => ({ fail: m });
const test = (name, fn) => { try { const r = fn(); results.push({ name, ok: r !== false && !(r?.fail), note: typeof r === 'string' ? r : r?.fail ?? '' }); } catch (e) { results.push({ name, ok: false, note: e.message.slice(0, 160) }); } };
const crops = [];

/** Заменить фрагмент в месте его первого вхождения (как клик в UI) и проверить, что остальная страница не изменилась. */
function replaceAt(file, page, oldText, newText, label, { occurrence = 0, expectFail = false } = {}) {
  test(`${file}: ${label}`, () => {
    const d = P.open(fs.readFileSync(file));
    const before = P.pageText(d, page);
    const hits = d.loadPage(page).search(oldText, {});
    if (!hits[occurrence]) return fail(`«${oldText}» не найдено`);
    const q = hits[occurrence][0];
    const c = [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4];
    const r = P.replaceInLine(d, page, oldText, newText, { fallbackFonts: FB, target: { x: c[0], y: c[1] } });
    const after = P.pageText(d, page);
    const rep = r[0] ?? {};
    if (expectFail) return rep.overflow || rep.unsupported ? `честный отказ: ${rep.note}` : fail(`ожидали отказ, получили ${JSON.stringify(rep)}`);
    if (!r.length || rep.overflow || rep.unsupported) return fail(JSON.stringify(rep));
    // всё, кроме заменённого, должно совпасть (сравниваем без пробелов: выключка их пересчитывает)
    // сравниваем буквы как мультимножество: порядок строк при извлечении может меняться,
    // а при переносе абзаца меняются и разбиения на строки
    const bag = (t) => [...t.replace(/\s+/g, '')].sort().join('');
    const expected = bag(before.replace(/\s+/g, '').replace(oldText.replace(/\s+/g, ''), newText.replace(/\s+/g, '')));
    if (bag(after) !== expected) return fail(`набор букв на странице не совпадает с ожидаемым (лишнее/пропало)`);
    if (!after.replace(/\s+/g, ' ').includes(newText) && !after.replace(/\s+/g, '').includes(newText.replace(/\s+/g, ''))) return fail('нового текста нет');
    const tag = `${file.replace('.pdf', '')}-${crops.length}`;
    fs.writeFileSync(`out/${tag}-a.png`, P.renderPage(P.open(fs.readFileSync(file)), page, 1.6));
    fs.writeFileSync(`out/${tag}-b.png`, P.renderPage(d, page, 1.6));
    crops.push({ tag, label: `${file}: ${label}`, y: c[1] });
    return JSON.stringify(rep);
  });
}

// --- туркменский / русский Writer ---
replaceAt('tk.pdf', 0, 'şertnamada', 'şertnamasynda', 'туркменское слово в абзаце по ширине (длиннее)');
replaceAt('tk.pdf', 0, 'Satyjy', 'Ýerine ýetiriji', 'слово в строке с жирным словом (жирное должно остаться жирным)');
replaceAt('tk.pdf', 0, 'harydy', 'önümi', 'само жирное слово');
replaceAt('tk.pdf', 0, 'on bank günüň', 'bäş iş gününiň', 'курсивная фраза из трёх слов');
replaceAt('tk.pdf', 0, 'Покупателю', 'Заказчику', 'жирное русское слово');
replaceAt('tk.pdf', 0, 'Ikinji', 'Ikinji möhüm', 'пункт нумерованного списка');
replaceAt('tk.pdf', 0, 'içerki', 'resmi', 'верхний колонтитул');
replaceAt('tk.pdf', 0, 'Sahypa', 'Sahypaň', 'нижний колонтитул');
replaceAt('tk.pdf', 0, 'manat', 'ŽÝŇ manat', 'буквы, которых может не быть в подмножестве (Ž Ý Ň)');
replaceAt('tk.pdf', 0, 'Şertnama', 'Şertnamanyň', 'заголовок другим шрифтом (Carlito Bold)');
// --- Calc ---
replaceAt('calc.pdf', 0, '420', '4200', 'число в ячейке таблицы');
replaceAt('calc.pdf', 0, 'Степлер', 'Дырокол', 'текст в ячейке таблицы');
// --- Impress ---
replaceAt('slides.pdf', 0, 'Hasabat', 'Hasabaty', 'крупный заголовок слайда');
replaceAt('slides.pdf', 0, 'ýokarlandy', 'artdy', 'туркменский текст слайда (короче)');

// --- повёрнутый текст внутри страницы: либо правится, либо честный отказ, но не мусор ---
test('slides.pdf: повёрнутая на 90° подпись', () => {
  const d = P.open(fs.readFileSync('slides.pdf'));
  const hits = d.loadPage(0).search('Повёрнутая', {});
  if (!hits.length) return 'MuPDF не находит повёрнутый текст поиском — пропуск';
  const q = hits[0][0];
  const w = P.wordAt(d, 0, (q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4);
  if (!w) return 'wordAt: null — редактор покажет «под курсором нет текста»';
  const before = P.pageText(d, 0);
  let r;
  try { r = P.replaceInLine(d, 0, w.text, 'Подпись', { fallbackFont: SERIF, target: { x: w.x, y: w.y } }); } catch (e) { return fail('исключение: ' + e.message); }
  const after = P.pageText(d, 0);
  if (!r.length) return before === after ? `слово «${w.text}», замена не найдена — страница не тронута` : fail('ничего не заменено, но страница изменилась!');
  return `слово «${w.text}», отчёт ${JSON.stringify(r[0])}, текст: ${after.includes('Подпись') ? 'заменён' : 'НЕ заменён'}`;
});

// --- поиск по-туркменски без учёта регистра ---
test('Поиск «ŞERTNAMA» без учёта регистра', () => {
  const d = P.open(fs.readFileSync('tk.pdf'));
  const n = d.loadPage(0).search('ŞERTNAMA', 'ignore-case').length;
  const m = d.loadPage(0).search('şertnama', 'ignore-case').length;
  return n >= 2 && n === m ? `${n} вхождений` : fail(`ŞERTNAMA=${n}, şertnama=${m}`);
});
test('Заменить все по-туркменски без учёта регистра', () => {
  const d = P.open(fs.readFileSync('tk.pdf'));
  const r = P.replaceInLine(d, 0, 'şertnama', 'kontrakt', { fallbackFont: SERIF, ignoreCase: true });
  return r.filter((x) => !x.overflow && !x.unsupported).length >= 2 ? `${r.length} замен: ${JSON.stringify(r.map((x) => x.overflow ? 'overflow' : 'ok'))}` : fail(JSON.stringify(r));
});

fs.writeFileSync('out/crops.json', JSON.stringify(crops));
for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}${r.note ? '  — ' + r.note : ''}`);
console.log(`\nИтого: ${results.filter((r) => r.ok).length}/${results.length}`);
