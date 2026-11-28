// Web Worker: держит открытый документ и выполняет все операции MuPDF вне UI-потока.
// Движок грузим динамически: обработчик сообщений должен быть назначен сразу,
// иначе сообщения, пришедшие пока грузится WASM, теряются.
let P = null;
const ready = import('./pdfops.js').then((m) => { P = m; });

let doc = null;
let fonts = null; // { sans, serif } — Uint8Array, грузятся из /fonts локально

let fontBase = null;

async function loadFonts() {
  if (fonts) return fonts;
  const base = new URL(fontBase);
  const get = (f) => fetch(new URL(f, base)).then((r) => {
    if (!r.ok) throw new Error(`Шрифт ${f} не найден`);
    return r.arrayBuffer();
  }).then((b) => new Uint8Array(b));
  const styles = ['Regular', 'Bold', 'Italic', 'BoldItalic'];
  const files = ['DejaVuSans.ttf', ...styles.map((st) => `LiberationSerif-${st}.ttf`), ...styles.map((st) => `LiberationSans-${st}.ttf`), 'PdfEdOcr.ttf'];
  const data = await Promise.all(files.map(get));
  const fam = (off) => ({ regular: data[off], bold: data[off + 1], italic: data[off + 2], boldItalic: data[off + 3] });
  // PdfEdOcr — Liberation Sans под другим именем: по нему правка узнаёт невидимый слой OCR над сканом
  fonts = { sans: data[0], serif: data[1], fallback: { serif: fam(1), sans: fam(5) }, ocr: data[9] };
  return fonts;
}

const need = () => {
  if (!doc) throw new Error('Документ не открыт');
  return doc;
};
const info = () => P.pageInfo(need());

// Все методы, доступные интерфейсу. Изменяющие возвращают свежий info().
const api = {
  init(base) { fontBase = base; return true; },
  async open(bytes, password) {
    await loadFonts();
    const next = P.open(bytes);
    if (next.needsPassword()) {
      if (password == null) { next.destroy(); throw new Error('NEED_PASSWORD'); }
      if (!next.authenticatePassword(password)) { next.destroy(); throw new Error('WRONG_PASSWORD'); }
    }
    doc?.destroy();
    doc = next;
    return { ...info(), flags: P.docFlags(doc) };
  },
  info,
  render(i, scale) {
    const r = P.renderImageData(need(), i, scale);
    return { result: r, transfer: [r.data.buffer] };
  },
  objects: (i) => P.listObjects(need(), i).filter((o) => o.type !== 'text'),
  hitTest: (i, x, y) => P.hitTest(need(), i, x, y),
  wordAt: (i, x, y) => P.wordAt(need(), i, x, y),
  selectText: (i, p, q) => P.selectText(need(), i, p, q),
  annotations: (i) => P.listAnnotations(need(), i),
  widgets: (i) => P.listWidgets(need(), i),
  search(text, matchCase = false) {
    const d = need(), hits = [];
    for (let i = 0; i < d.countPages(); i++) {
      const page = d.loadPage(i);
      for (const quads of page.search(text, matchCase ? {} : 'ignore-case')) {
        const xs = quads.flatMap((q) => [q[0], q[2], q[4], q[6]]), ys = quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
        hits.push({ page: i, rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
      }
      page.destroy();
    }
    return hits;
  },
  save() {
    const bytes = P.save(need());
    return { result: bytes, transfer: [bytes.buffer] };
  },
  extract(pages) {
    const bytes = P.extractPages(need(), pages);
    return { result: bytes, transfer: [bytes.buffer] };
  },

  // ---- изменения ----
  undo() { P.undo(need()); return info(); },
  redo() { P.redo(need()); return info(); },
  deletePages(ix) { P.deletePages(need(), ix); return info(); },
  reorder(order) { P.reorderPages(need(), order); return info(); },
  rotate(ix, d) { P.rotatePages(need(), ix, d); return info(); },
  insertBlank(at, w, h) { P.insertBlankPage(need(), at, w, h); return info(); },
  duplicate(i) { P.duplicatePage(need(), i); return info(); },
  insertPdf(bytes, at) { P.insertFromPdf(need(), bytes, at); return info(); },
  deleteInRect(i, rect, kinds) { P.deleteInRect(need(), i, rect, kinds); return info(); },
  deleteObject(i, obj) {
    // путь удаляем точечно (соседи в той же рамке остаются); если не нашли в потоке — по рамке
    if (obj.type === 'path') {
      try { P.deletePath(need(), i, obj); return info(); } catch { /* ниже — запасной способ */ }
    }
    P.deleteInRect(need(), i, obj.bbox, { images: obj.type === 'image', paths: obj.type === 'path', text: obj.type === 'text' });
    return info();
  },
  moveImage(i, obj, dx, dy) { P.moveImage(need(), i, obj, dx, dy); return info(); },
  // ---- OCR: картинка страницы для распознавания и невидимый текстовый слой ----
  renderForOcr(i) {
    const d = need();
    const pg = P.pageInfo(d).pages[i];
    const scale = Math.min(300 / 72, Math.sqrt(24e6 / Math.max(1, pg.w * pg.h))); // ~300 dpi, но не больше 24 Мпикс
    const png = P.renderPage(d, i, scale);
    return { result: { png, scale, origin: [pg.x0, pg.y0], hasText: P.pageText(d, i).trim().length > 0 }, transfer: [png.buffer] };
  },
  addOcr(i, payload) {
    const r = P.addOcrLayer(need(), i, payload, fonts.ocr);
    return { ...info(), words: r.words };
  },
  moveObject(i, obj, dx, dy) {
    if (obj.type === 'image') P.moveImage(need(), i, obj, dx, dy);
    else if (obj.type === 'path') P.movePath(need(), i, obj, dx, dy);
    else if (obj.type === 'text') P.moveText(need(), i, obj.bbox, dx, dy);
    else throw new Error('Этот объект не перемещается');
    return info();
  },
  replaceText(i, oldText, newText, target) {
    const report = P.replaceInLine(need(), i, oldText, newText, { fallbackFonts: fonts.fallback, target });
    return { ...info(), report };
  },
  replaceAll(from, to, matchCase = false) {
    const d = need();
    const report = P.op(d, 'Заменить везде', () => {
      const all = [];
      for (let i = 0; i < d.countPages(); i++) {
        all.push(...P.replaceInLine(d, i, from, to, { fallbackFonts: fonts.fallback, ignoreCase: !matchCase }).map((r) => ({ ...r, page: i })));
      }
      return all;
    });
    return { ...info(), report };
  },
  insertText(i, args) { P.insertText(need(), i, { ...args, fontData: fonts.sans }); return info(); },
  insertImage(i, rect, bytes) { P.insertImage(need(), i, rect, bytes); return info(); },
  imageSize: (bytes) => P.imageSize(bytes),
  addAnnotation(i, type, props) { P.addAnnotation(need(), i, type, props); return info(); },
  deleteAnnotation(i, idx) { P.deleteAnnotation(need(), i, idx); return info(); },
  moveAnnotation(i, idx, dx, dy) { P.moveAnnotation(need(), i, idx, dx, dy); return info(); },
  setWidget(i, idx, value) { P.setWidgetValue(need(), i, idx, value); return info(); },
  flatten() { P.flatten(need()); return info(); },
};

self.onmessage = async ({ data: { id, method, args } }) => {
  try {
    await ready;
    const fn = api[method];
    if (!fn) throw new Error(`Нет метода ${method}`);
    let out = await fn(...args);
    let transfer = [];
    if (out && out.transfer) ({ result: out, transfer } = out);
    self.postMessage({ id, ok: true, result: out }, transfer);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e?.message ?? String(e) });
  }
};
