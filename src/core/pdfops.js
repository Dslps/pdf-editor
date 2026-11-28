// Ядро операций над PDF поверх MuPDF.js. Работает одинаково в Node и в браузере.
// Координаты везде в "пространстве MuPDF": точки (1/72 дюйма), начало в левом верхнем углу, Y вниз.
import * as mupdf from 'mupdf';
import * as CS from './content.js';

/*
 * Память WASM не видна сборщику мусора JS: обёртки маленькие, а держат мегабайты внутри.
 * Поэтому все временные объекты MuPDF (страницы, разбор текста, устройства, контуры...)
 * освобождаем явно. scope(fn) вызывает fn(keep) и в конце уничтожает всё, что прошло через keep.
 */
function scope(fn) {
  const bag = [];
  const keep = (o) => { if (o && typeof o.destroy === 'function') bag.push(o); return o; };
  try {
    return fn(keep);
  } finally {
    for (let k = bag.length - 1; k >= 0; k--) { try { bag[k].destroy(); } catch { /* уже освобождён */ } }
  }
}
/**
 * track(doc, fn): все страницы, загруженные через doc.loadPage внутри fn, освобождаются после fn.
 * Вложенные вызовы допустимы (освобождает самый внешний).
 */
function track(doc, fn) {
  if (doc._tracking) return fn();
  const orig = doc.loadPage;
  const pages = [];
  doc._tracking = true;
  doc.loadPage = function (i) { const pg = orig.call(this, i); pages.push(pg); return pg; };
  try {
    return fn();
  } finally {
    delete doc.loadPage; // снова метод класса
    doc._tracking = false;
    for (const pg of pages) {
      try { for (const a of pg._annots ?? []) a.destroy(); for (const w of pg._widgets ?? []) w.destroy(); } catch { /* */ }
      try { pg.destroy(); } catch { /* */ }
    }
  }
}
/** Освободить аргументы-обёртки, которые MuPDF передаёт в колбэки устройства. */
const drop = (...objs) => { for (const o of objs) { try { o?.destroy?.(); } catch { /* */ } } };

// ---------- Документ ----------

export function open(bytes) {
  let doc;
  try {
    doc = new mupdf.PDFDocument(bytes);
  } catch (e) {
    throw new Error(`Не удалось открыть PDF: файл повреждён или это не PDF (${e.message})`);
  }
  doc.enableJournal(); // нужно для undo/redo
  return doc;
}

/** Отмена/повтор. Номера объектов после отмены переиспользуются — сбрасываем кэш кодировок шрифтов. */
export function undo(doc) {
  doc.undo();
  encoderCache.delete(doc);
}
export function redo(doc) {
  doc.redo();
  encoderCache.delete(doc);
}

/** Подписан ли документ, запрещено ли его изменение владельцем, зашифрован ли. */
export function docFlags(doc) {
  let signed = false;
  // В MuPDF.js .get() на отсутствующем (null) объекте падает — каждую ступень проверяем
  const step = (o, k) => (o && !o.isNull() ? o.get(k) : null);
  const fields = step(step(doc.getTrailer(), 'Root'), 'AcroForm');
  const walk = (arr, depth = 0) => {
    if (!arr || !arr.isArray() || depth > 20 || signed) return;
    arr.forEach((f) => {
      const o = f.resolve();
      if (!o || o.isNull() || !o.isDictionary()) return;
      const ft = o.get('FT');
      if (ft.isName() && ft.asName() === 'Sig' && !o.get('V').isNull()) signed = true;
      walk(o.get('Kids'), depth + 1);
    });
  };
  walk(step(fields, 'Fields'));
  const encrypted = !doc.getTrailer().get('Encrypt').isNull();
  const restricted = encrypted && (!doc.hasPermission('edit') || !doc.hasPermission('annotate'));
  return { signed, restricted, encrypted };
}

export function save(doc) {
  // garbage=yes, а не compact/deduplicate: при перенумерации объектов MuPDF 1.28 теряет тело потока
  // у картинок, которые до этого читались (resolve) — картинка в сохранённом файле пропадает.
  return doc.saveToBuffer('garbage=yes,compress=yes').asUint8Array().slice(); // копия из памяти WASM
}

/** Обёртка операции: всё внутри fn становится одним шагом undo. */
export function op(doc, name, fn) {
  return track(doc, () => {
    doc.beginOperation(name);
    try {
      const r = fn();
      doc.endOperation();
      return r;
    } catch (e) {
      doc.abandonOperation();
      throw e;
    }
  });
}

/** Обёртка для функций чтения: освобождает загруженные страницы. */
export const read = (doc, fn) => track(doc, fn);

// ---------- Страницы ----------

export const deletePage = (doc, i) => op(doc, 'Удалить страницу', () => doc.deletePage(i));

/** order: новый порядок старых индексов, напр. [2,0,1]. Отсутствующие индексы удаляются. */
export const reorderPages = (doc, order) => op(doc, 'Переставить страницы', () => doc.rearrangePages(order));

/** Повернуть на +90/-90/180 относительно текущего угла. */
export function rotatePage(doc, i, delta) {
  return op(doc, 'Повернуть страницу', () => {
    const obj = doc.findPage(i);
    const cur = obj.getInheritable('Rotate');
    const now = cur.isNull() ? 0 : cur.asNumber();
    obj.put('Rotate', (((now + delta) % 360) + 360) % 360);
  });
}

export function insertBlankPage(doc, at, width = 595, height = 842) {
  return op(doc, 'Вставить пустую страницу', () => {
    const page = doc.addPage([0, 0, width, height], 0, {}, '');
    doc.insertPage(at, page);
  });
}

export function duplicatePage(doc, i) {
  return op(doc, 'Дублировать страницу', () => doc.graftPage(i + 1, doc, i));
}

/** Вставить страницы другого PDF (srcPages: индексы, по умолчанию все) в позицию at (-1 = в конец). */
export function insertFromPdf(doc, srcBytes, at = -1, srcPages = null) {
  return op(doc, 'Вставить страницы из файла', () => {
    const src = new mupdf.PDFDocument(srcBytes);
    const map = doc.newGraftMap(); // общая карта, чтобы шрифты/картинки не дублировались
    const list = srcPages ?? [...Array(src.countPages()).keys()];
    let pos = at < 0 ? doc.countPages() : at;
    for (const p of list) map.graftPage(pos++, src, p);
  });
}

/** Извлечь страницы в новый PDF (разделение документа). */
export function extractPages(doc, pages) {
  const out = new mupdf.PDFDocument();
  const map = out.newGraftMap();
  pages.forEach((p, k) => map.graftPage(k, doc, p));
  return save(out);
}

// ---------- Рендер ----------

export function renderPage(doc, i, scale = 1.5) {
  const page = doc.loadPage(i);
  const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
  return pix.asPNG();
}

/** Рендер для canvas: RGBA пиксели без кодирования в PNG. */
export function renderImageData(doc, i, scale = 1.5) {
  const page = doc.loadPage(i);
  const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, true, true);
  const out = { width: pix.getWidth(), height: pix.getHeight(), data: new Uint8ClampedArray(pix.getPixels()) };
  pix.destroy();
  page.destroy();
  return out;
}

// ---------- Объекты на странице ----------

const xform = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Рамка контура в координатах страницы (по опорным точкам; для кривых чуть с запасом). */
function pathBounds(path, ctm, lineWidth = 0) {
  const xs = [], ys = [];
  const add = (...c) => { for (let k = 0; k < c.length; k += 2) { const [x, y] = xform(ctm, c[k], c[k + 1]); xs.push(x); ys.push(y); } };
  path.walk({ moveTo: add, lineTo: add, curveTo: add });
  if (!xs.length) return [0, 0, 0, 0];
  const h = lineWidth / 2;
  return [Math.min(...xs) - h, Math.min(...ys) - h, Math.max(...xs) + h, Math.max(...ys) + h];
}

/**
 * Список объектов страницы с рамками: картинки, векторные фигуры, текстовые строки.
 * Это то, по чему пользователь кликает в редакторе.
 */
export function listObjects(doc, i) {
  return scope((keep) => {
    const page = keep(doc.loadPage(i));
    const out = [];
    const dev = keep(new mupdf.Device({
      fillImage(image, ctm) {
        out.push({ type: 'image', bbox: mupdf.Rect.transform([0, 0, 1, 1], ctm), size: [image.getWidth(), image.getHeight()] });
        drop(image);
      },
      fillPath(path, evenOdd, ctm, cs, color) {
        out.push({ type: 'path', bbox: pathBounds(path, ctm), fill: color });
        drop(path, cs);
      },
      strokePath(path, stroke, ctm, cs, color) {
        out.push({ type: 'path', bbox: pathBounds(path, ctm, stroke.getLineWidth()), stroke: color });
        drop(path, stroke, cs);
      },
    }));
    page.runPageContents(dev, mupdf.Matrix.identity);
    dev.close();

    // Текст берём из структурированного текста: там уже собраны строки, шрифт и размер.
    const st = JSON.parse(keep(page.toStructuredText('preserve-spans')).asJSON());
    for (const block of st.blocks) {
      if (block.type !== 'text') continue;
      const bb = block.bbox;
      for (const line of block.lines) {
        const b = line.bbox;
        out.push({
          type: 'text',
          text: line.text,
          bbox: [b.x, b.y, b.x + b.w, b.y + b.h],
          block: [bb.x, bb.y, bb.x + bb.w, bb.y + bb.h], // весь текстовый блок (абзац) — для выделения с Shift
          font: line.font?.name,
          size: line.font?.size,
          origin: [line.x, line.y],
        });
      }
    }
    return out;
  });
}

/**
 * Удалить объекты в прямоугольнике. kinds = { text, images, paths }.
 * Под капотом redaction без чёрных плашек: объекты реально удаляются из потока страницы.
 */
export function deleteInRect(doc, i, rect, kinds = { text: true, images: true, paths: true }) {
  return op(doc, 'Удалить объекты', () => {
    const page = doc.loadPage(i);
    const a = page.createAnnotation('Redact');
    a.setRect(rect);
    page.applyRedactions(
      false,
      kinds.images ? mupdf.PDFPage.REDACT_IMAGE_REMOVE : mupdf.PDFPage.REDACT_IMAGE_NONE,
      kinds.paths ? mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED : mupdf.PDFPage.REDACT_LINE_ART_NONE,
      kinds.text ? mupdf.PDFPage.REDACT_TEXT_REMOVE : mupdf.PDFPage.REDACT_TEXT_NONE,
    );
  });
}

// ---------- Точечная правка потока содержимого ----------

/** Поток содержимого страницы одной строкой latin1 (массив потоков склеивается). */
/** Содержимое потока строкой latin1; буфер в памяти WASM освобождается сразу. */
function streamText(o) {
  const b = o.readStream();
  try { return CS.bytesToLatin1(b.asUint8Array()); } finally { b.destroy(); }
}
function readContent(pobj) {
  return scope((keep) => {
    const c = keep(pobj.get('Contents'));
    if (c.isNull()) return '';
    if (c.isArray()) {
      const parts = [];
      for (let k = 0; k < c.length; k++) parts.push(streamText(keep(c.get(k))));
      return parts.join('\n');
    }
    return streamText(c);
  });
}
function writeContent(doc, pobj, src) {
  scope((keep) => {
    // буфер WASM создаём сами и освобождаем сразу (иначе его освободит только сборщик мусора JS)
    const bytes = keep(new mupdf.Buffer(CS.latin1ToBytes(src)));
    // всегда новый поток: старый может быть общим для нескольких страниц
    const st = keep(doc.addStream(bytes, {}));
    pobj.put('Contents', st);
  });
}

/** Ширины глифов шрифтов из словаря ресурсов — для вычисления положения букв в потоке. */
function fontWidths(doc, res) {
  const cache = new Map();
  const fonts = res && res.isDictionary() ? res.get('Font') : null;
  return (name) => {
    if (cache.has(name)) return cache.get(name);
    let r = null;
    try {
      const ref = fonts && fonts.isDictionary() ? fonts.get(name) : null;
      if (ref && !ref.isNull()) { const enc = getEncoder(doc, ref); if (enc) r = { bytes: enc.bytes, width: (c) => enc.width(c) }; }
    } catch { r = null; }
    cache.set(name, r);
    return r;
  };
}

/** Все закрашенные пути страницы и форм первого уровня, с оценкой рамки на экране. */
function pathEntries(doc, page) {
  const pobj = page.getObject();
  const src = readContent(pobj);
  const ops = CS.parseOps(src);
  const toView = page.getTransform();
  const res = pobj.getInheritable('Resources');
  const out = [];
  const est = (p) => {
    const M = CS.concat(p.ctm, toView);
    const v = p.pts.map(([x, y]) => CS.apply(M, x, y));
    if (!v.length) return null;
    let r = [Math.min(...v.map((q) => q[0])), Math.min(...v.map((q) => q[1])), Math.max(...v.map((q) => q[0])), Math.max(...v.map((q) => q[1]))];
    const stroke = !/^(f|F|f\*)$/.test(p.op);
    if (stroke) { const h = (p.lw || 1) * Math.sqrt(Math.abs(M[0] * M[3] - M[1] * M[2])) / 2; r = [r[0] - h, r[1] - h, r[2] + h, r[3] + h]; }
    return { bbox: r, fill: /^(f|F|f\*|B|B\*|b|b\*)$/.test(p.op), stroke };
  };
  const forms = [];
  CS.interpret(ops, {
    path: (p) => { const e = est(p); if (e) out.push({ ...p, ...e, owner: null }); },
    xobject: (x) => forms.push(x),
  });
  const xo = res.isDictionary() ? res.get('XObject') : null;
  for (const f of forms) {
    if (!xo || !xo.isDictionary()) break;
    const ref = xo.get(f.name);
    if (ref.isNull()) continue;
    const x = ref.resolve();
    if (!x.get('Subtype').isName() || x.get('Subtype').asName() !== 'Form') continue;
    const m = x.get('Matrix');
    const fm = m.isArray() ? [0, 1, 2, 3, 4, 5].map((k) => m.get(k).asNumber()) : CS.IDENTITY;
    if (!ref.isStream()) continue;
    const fsrc = streamText(ref);
    const fops = CS.parseOps(fsrc);
    CS.interpret(fops, { path: (p) => { const e = est(p); if (e) out.push({ ...p, ...e, owner: { ...f, ref, src: fsrc, ops: fops } }); } }, () => null, CS.concat(fm, f.ctm));
  }
  return { src, ops, entries: out };
}

/** Путь в потоке, соответствующий объекту из listObjects (по рамке и типу). */
function findPath(doc, page, obj) {
  const all = pathEntries(doc, page);
  let best = null, score = Infinity;
  for (const e of all.entries) {
    if (obj.fill && !e.fill && !obj.stroke) continue;
    if (obj.stroke && !e.stroke && !obj.fill) continue;
    const d = e.bbox.reduce((s, v, k) => s + Math.abs(v - obj.bbox[k]), 0);
    if (d < score) { score = d; best = e; }
  }
  const size = (obj.bbox[2] - obj.bbox[0]) + (obj.bbox[3] - obj.bbox[1]);
  if (!best || score > Math.max(4, size * 0.2)) return null;
  return { ...all, e: best };
}

/** Применить правки к потоку, в котором лежит путь (страница или копия формы). */
function editPathStream(doc, page, found, edits) {
  const pobj = page.getObject();
  const { e } = found;
  if (!e.owner) { writeContent(doc, pobj, CS.splice(found.src, edits)); return; }
  // путь внутри формы: форма может использоваться и в других местах — правим её копию
  const old = e.owner.ref.resolve();
  const dict = doc.newDictionary();
  old.forEach((v, k) => { if (!['Length', 'Filter', 'DecodeParms'].includes(k)) dict.put(k, v); });
  // рамку формы расширяем на все стороны: сдвинутый путь не должен обрезаться
  const bb = old.get('BBox');
  if (bb.isArray()) {
    const b = [0, 1, 2, 3].map((k) => bb.get(k).asNumber());
    const w = b[2] - b[0], h = b[3] - b[1];
    const nb = doc.newArray(); for (const v of [b[0] - w * 10, b[1] - h * 10, b[2] + w * 10, b[3] + h * 10]) nb.push(v);
    dict.put('BBox', nb);
  }
  const buf = new mupdf.Buffer(CS.latin1ToBytes(CS.splice(e.owner.src, edits)));
  const fresh = doc.addStream(buf, dict);
  buf.destroy();
  const res = ownResources(doc, pobj);
  let xo = res.get('XObject');
  if (!xo.isDictionary()) { xo = doc.newDictionary(); res.put('XObject', xo); }
  const name = 'Fx' + Math.random().toString(36).slice(2, 8);
  xo.put(name, fresh);
  const doOp = found.ops[e.owner.index];
  writeContent(doc, pobj, CS.splice(found.src, [{ at: doOp.s, del: doOp.e - doOp.s, ins: `/${name} Do` }]));
}

/** Сдвинуть векторный путь (линию, фигуру) на dx, dy экранных единиц. */
export function movePath(doc, i, obj, dx, dy) {
  return op(doc, 'Переместить графику', () => {
    const page = doc.loadPage(i);
    const found = findPath(doc, page, obj);
    if (!found) throw new Error('Графический объект не найден в потоке страницы');
    const { e } = found;
    if (e.clip) throw new Error('Этот путь одновременно служит обтравкой — перемещение сломает соседние объекты');
    const ops = e.owner ? e.owner.ops : found.ops;
    // сдвиг в пространстве PDF → в пространстве пути: X = C·T·C⁻¹
    const vp = viewToPdf(page);
    const T = [1, 0, 0, 1, vp[0] * dx + vp[2] * dy, vp[1] * dx + vp[3] * dy];
    const Ci = CS.invert(e.ctm);
    if (!Ci) throw new Error('Вырожденная матрица пути');
    const X = CS.concat(CS.concat(e.ctm, T), Ci);
    editPathStream(doc, page, found, [
      { at: ops[e.start].s, ins: `q ${CS.fmt(X)} cm\n` },
      { at: ops[e.end].e, ins: '\nQ' },
    ]);
  });
}

/** Удалить ровно один путь (в отличие от удаления по рамке, соседей не трогает). */
export function deletePath(doc, i, obj) {
  return op(doc, 'Удалить графику', () => {
    const page = doc.loadPage(i);
    const found = findPath(doc, page, obj);
    if (!found) throw new Error('Графический объект не найден в потоке страницы');
    const ops = found.e.owner ? found.e.owner.ops : found.ops;
    const p = ops[found.e.end];
    editPathStream(doc, page, found, [{ at: p.s, del: p.e - p.s, ins: 'n' }]);
  });
}

/**
 * Порядок чтения: перед вырезанием текста ставим в поток метку перед оператором, который рисовал
 * первую букву правки. После вырезания новый текст вставляется на место метки, а не в конец страницы.
 * anchor — точка (начало буквы) в пространстве PDF. Возвращает имя метки или null.
 */
function markAnchor(doc, page, anchor) {
  if (!anchor) return null;
  const pobj = page.getObject();
  const src = readContent(pobj);
  const ops = CS.parseOps(src);
  let hit = -1;
  CS.interpret(ops, {
    show: ({ index, glyphs }) => {
      if (hit >= 0 || !glyphs) return;
      if (glyphs.some(([x, y]) => Math.abs(x - anchor[0]) < 1 && Math.abs(y - anchor[1]) < 1)) hit = index;
    },
  }, fontWidths(doc, pobj.getInheritable('Resources')));
  if (hit < 0) return null;
  const name = 'PdfEd' + Math.random().toString(36).slice(2, 8);
  writeContent(doc, pobj, CS.splice(src, [{ at: ops[hit].s, ins: `/${name} MP\n` }]));
  return name;
}

/** Вставить ops (BT…ET в пространстве PDF) на место метки; если метки нет — в конец. */
function placeContent(doc, page, mark, body) {
  const pobj = page.getObject();
  const wrapped = `q 0 Tc 0 Tw 0 Ts\n${body}\nQ`;
  if (mark) {
    const src = readContent(pobj);
    const ops = CS.parseOps(src);
    const m = ops.findIndex((o) => o.op === 'MP' && o.args[0]?.name === mark);
    if (m >= 0) {
      let st = null;
      const states = [];
      CS.interpret(ops, { op: (idx, s) => { if (idx === m) st = s; states[idx] = s; } }, fontWidths(doc, pobj.getInheritable('Resources')));
      const inv = st && CS.invert(st.g.ctm);
      if (st && inv) {
        const mk = ops[m];
        const block = `q ${CS.fmt(inv)} cm\n${wrapped}\nQ\n`;
        if (!st.inText) {
          writeContent(doc, pobj, CS.splice(src, [{ at: mk.s, del: mk.e - mk.s, ins: block }]));
          return true;
        }
        // внутри BT…ET: закрываем текстовый объект, вставляем свой, открываем заново с тем же положением
        let nextShowRaw = false;
        for (let k = m + 1; k < ops.length; k++) {
          const o = ops[k].op;
          if (['Td', 'TD', 'Tm', 'T*', "'", '"', 'ET'].includes(o)) break;
          if (o === 'Tj' || o === 'TJ') { nextShowRaw = true; break; }
        }
        if (!nextShowRaw || st.tmKnown) {
          let tj = '';
          if (nextShowRaw) {
            const Li = CS.invert(st.Tlm);
            const d = Li ? CS.concat(st.Tm, Li)[4] : 0;
            const scale = st.g.size * (st.g.Tz / 100);
            if (Math.abs(d) > 1e-6 && scale) tj = ` [${+(-d * 1000 / scale).toFixed(3)}] TJ`;
          }
          writeContent(doc, pobj, CS.splice(src, [{ at: mk.s, del: mk.e - mk.s, ins: `ET\n${block}BT ${CS.fmt(st.Tlm)} Tm${tj}\n` }]));
          return true;
        }
        // положение внутри строки неизвестно — ставим сразу после этого текстового объекта
        const et = ops.findIndex((o, k) => k > m && o.op === 'ET');
        if (et > 0) {
          const ctm = states[et]?.g.ctm ?? st.g.ctm;
          const inv2 = CS.invert(ctm);
          if (inv2) {
            writeContent(doc, pobj, CS.splice(src, [
              { at: ops[et].e, ins: `\nq ${CS.fmt(inv2)} cm\n${wrapped}\nQ\n` },
              { at: mk.s, del: mk.e - mk.s, ins: '' },
            ]));
            return true;
          }
        }
      }
      // метка есть, но вставить на место нельзя — убираем её
      writeContent(doc, pobj, CS.splice(src, [{ at: ops[m].s, del: ops[m].e - ops[m].s, ins: '' }]));
    }
  }
  return false;
}

// ---------- Вставка текста и картинок прямо в содержимое страницы ----------

const fontCache = new WeakMap(); // doc -> Map(fontName -> {font, ref})

/*
 * MuPDF запоминает, какие шрифты и картинки уже добавлены в документ (чтобы не дублировать),
 * но эта таблица НЕ откатывается при undo: после отмены doc.addFont/addImage возвращают ссылку
 * на удалённый объект. Поэтому встраиваем через временный документ и копируем (graftObject) —
 * так всегда создаются настоящие новые объекты.
 */
function embedFresh(doc, make) {
  const tmp = new mupdf.PDFDocument();
  try {
    return doc.graftObject(make(tmp));
  } finally {
    tmp.destroy();
  }
}

/** Объект шрифта, на который указывает ref, всё ещё есть в документе (после undo его может не быть). */
function fontObjectAlive(doc, ref) {
  const num = objNum(ref);
  if (num === null || num >= doc.countObjects()) return false;
  const o = ref.resolve();
  return o.isDictionary() && o.get('Type').isName() && o.get('Type').asName() === 'Font';
}

function getFont(doc, name, data) {
  let m = fontCache.get(doc);
  if (!m) fontCache.set(doc, (m = new Map()));
  let entry = m.get(name);
  // шрифт встраивается внутри операции; если её отменили (undo), объекта больше нет —
  // тогда встраиваем заново, иначе новый текст ссылался бы в пустоту и не отображался
  if (entry && !fontObjectAlive(doc, entry.ref)) entry = null;
  if (!entry) {
    const font = entry?.font ?? new mupdf.Font(name, data);
    entry = { font, ref: embedFresh(doc, (tmp) => tmp.addFont(font)) }; // Type0/Identity-H: любые символы Юникода
    m.set(name, entry);
  }
  return entry;
}

/** Добавить поток содержимого и ресурс к странице. */
function appendContent(doc, page, resKind, resName, resRef, ops) {
  const pobj = page.getObject();
  const res = ownResources(doc, pobj);
  let dict = res.get(resKind);
  if (dict.isNull()) { dict = doc.newDictionary(); res.put(resKind, dict); }
  dict.put(resName, resRef);

  // Обёртка q ... Q, чтобы не сломать состояние графики существующего содержимого
  const stream = doc.addStream(`q\n${ops}\nQ\n`, {});
  const prefix = doc.addStream('q\n', {});
  const suffix = doc.addStream('Q\n', {});
  const contents = pobj.get('Contents');
  const arr = doc.newArray();
  arr.push(prefix);
  if (contents.isArray()) contents.forEach((c) => arr.push(c));
  else if (!contents.isNull()) arr.push(contents);
  arr.push(suffix);
  arr.push(stream);
  pobj.put('Contents', arr);
}

/*
 * Три системы координат:
 *  view — то, что видит пользователь (MuPDF: с учётом поворота страницы, Y вниз);
 *  pdf  — пространство страницы PDF (Y вверх, без поворота);
 *  W    — pdf с перевёрнутой осью Y: "неповёрнутая" страница, в ней строки текста горизонтальны.
 * Конкатенация: Matrix.concat(a, b) = сначала a, потом b.
 */
const FLIP = [1, 0, 0, -1, 0, 0];
const mcat = (a, b) => mupdf.Matrix.concat(a, b);
const viewToPdf = (page) => mupdf.Matrix.invert(page.getTransform());
const viewToW = (page) => mcat(viewToPdf(page), FLIP);
const wToView = (page) => mcat(FLIP, page.getTransform());
const fmtM = (m) => m.map((v) => +v.toFixed(4)).join(' ');

/** view -> pdf */
function toPdfSpace(page, x, y) {
  return xform(viewToPdf(page), x, y);
}

/** Матрица cm, которая рисует картинку прямо (не повёрнутой) в прямоугольнике rect на экране. */
function uprightImageMatrix(page, rect) {
  // единичный квадрат картинки: (0,1) — левый верх, (0,0) — левый низ
  const V = [rect[2] - rect[0], 0, 0, -(rect[3] - rect[1]), rect[0], rect[3]];
  return mcat(V, viewToPdf(page));
}

/** Матрица текста, при которой буквы стоят ровно на экране; e,f — базовая точка в view. */
function uprightTextMatrix(page, x, y) {
  const Ti = viewToPdf(page);
  const lin = mcat(FLIP, [Ti[0], Ti[1], Ti[2], Ti[3], 0, 0]);
  const [px, py] = xform(Ti, x, y);
  return [lin[0], lin[1], lin[2], lin[3], px, py];
}

const hex2 = (n) => n.toString(16).padStart(4, '0');

/**
 * Вписать текст в страницу как настоящий текст (не аннотация).
 * x, y — базовая линия первой строки. color — [r,g,b] 0..1.
 */
export function insertText(doc, i, { x, y, text, size = 12, color = [0, 0, 0], fontName = 'DejaVuSans', fontData }) {
  return op(doc, 'Вставить текст', () => {
    const page = doc.loadPage(i);
    const { font, ref } = getFont(doc, fontName, fontData);
    const resName = 'F' + fontName.replace(/[^A-Za-z0-9]/g, '');
    let ops = `BT /${resName} ${size} Tf ${color.join(' ')} rg\n`;
    String(text).split('\n').forEach((ln, k) => {
      // каждая строка — своя матрица: так текст ровный на экране при любом повороте страницы
      const tm = uprightTextMatrix(page, x, y + k * size * 1.2);
      const gids = [...ln].map((ch) => hex2(font.encodeCharacter(ch.codePointAt(0)))).join('');
      ops += `${fmtM(tm)} Tm <${gids}> Tj\n`;
    });
    ops += 'ET';
    appendContent(doc, page, 'Font', resName, ref, ops);
  });
}

/** Вставить картинку (PNG/JPEG байты) в прямоугольник rect. */
export function insertImage(doc, i, rect, imageBytes) {
  return op(doc, 'Вставить картинку', () => {
    const page = doc.loadPage(i);
    const image = new mupdf.Image(imageBytes);
    const ref = embedFresh(doc, (tmp) => tmp.addImage(image));
    const name = 'Im' + Math.random().toString(36).slice(2, 8);
    appendContent(doc, page, 'XObject', name, ref, `${fmtM(uprightImageMatrix(page, rect))} cm /${name} Do`);
  });
}

/** Переместить картинку: стереть и нарисовать её же со сдвигом, сохранив исходную ориентацию. */
export function moveImage(doc, i, obj, dx, dy) {
  return op(doc, 'Переместить картинку', () => {
    const page = doc.loadPage(i);
    let img = null, ctm = null;
    const dev = new mupdf.Device({
      fillImage(image, m) {
        const b = mupdf.Rect.transform([0, 0, 1, 1], m);
        if (!img && b.every((v, k) => Math.abs(v - obj.bbox[k]) < 0.5)) { img = image; ctm = m; }
      },
    });
    page.runPageContents(dev, mupdf.Matrix.identity);
    dev.close();
    if (!img) throw new Error('Картинка не найдена');
    const ref = embedFresh(doc, (tmp) => tmp.addImage(img));
    const a = page.createAnnotation('Redact');
    a.setRect(obj.bbox);
    page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_NONE);
    const pg = doc.loadPage(i);
    const moved = [ctm[0], ctm[1], ctm[2], ctm[3], ctm[4] + dx, ctm[5] + dy]; // в координатах экрана
    const name = 'Im' + Math.random().toString(36).slice(2, 8);
    appendContent(doc, pg, 'XObject', name, ref, `${fmtM(mcat(moved, viewToPdf(pg)))} cm /${name} Do`);
  });
}

/**
 * Сдвинуть текст: все строки, большая часть букв которых внутри rect (экран), переносятся на dx, dy.
 * Шрифт, кегль, цвет, масштаб и положение каждой буквы сохраняются; в потоке текст остаётся на своём месте.
 */
export function moveText(doc, i, rect, dx, dy) {
  return op(doc, 'Переместить текст', () => {
    const page = doc.loadPage(i);
    const picked = pageLines(page).filter((l) => {
      const ink = inkOf(l);
      if (!ink.length) return false;
      const LV = mcat(mupdf.Matrix.invert(l.F), wToView(page));
      const inside = ink.filter((c) => { const [x, y] = xform(LV, (c.x + charRight(c)) / 2, c.y - c.size * 0.3); return inRect(rect, x, y, 0.5); });
      return inside.length * 2 >= ink.length;
    });
    if (!picked.length) throw new Error('В выделении нет текста');
    // шрифты — до вырезания
    const fx = fontIndex(doc, page);
    const fonts = new Map();
    for (const name of new Set(picked.flatMap((l) => inkOf(l).map((c) => c.font)))) {
      const need = [...new Set(picked.flatMap((l) => inkOf(l)).filter((c) => c.font === name).map((c) => c.c))];
      const f = fx.pick(name, need);
      if (!f) throw new Error(`Шрифт «${name}» не поддерживается — текст не перемещён`);
      fonts.set(name, f);
    }
    const hscale = (f, ch) => {
      const code = f.enc.all.get(ch.c);
      const n = code === undefined ? 0 : (f.enc.width(code, ch.c) / 1000) * ch.size;
      if (n <= 0) return 1;
      const h = (charRight(ch) - ch.x) / n;
      return h > 0.3 && h < 3 && Math.abs(h - 1) > 0.02 ? h : 1;
    };
    const first = inkOf(picked[0])[0];
    const LP0 = mcat(mupdf.Matrix.invert(picked[0].F), FLIP);
    const mark = markAnchor(doc, page, xform(LP0, first.x, first.y));
    // вырезаем
    for (const l of picked) {
      const LV = mcat(mupdf.Matrix.invert(l.F), wToView(page));
      if (l.ang === 0) {
        const q = l.chars;
        const r = [Math.min(...q.map((c) => Math.min(c.quad[0], c.quad[4]))), Math.min(...q.map((c) => Math.min(c.quad[1], c.quad[3]))) + 0.5,
          Math.max(...q.map(charRight)), Math.max(...q.map((c) => Math.max(c.quad[5], c.quad[7]))) - 0.5];
        page.createAnnotation('Redact').setRect(mupdf.Rect.transform(r, LV));
      } else {
        for (const c of inkOf(l)) {
          const cx = (c.x + charRight(c)) / 2, cy = c.y - c.size * 0.3, h = Math.max(0.3, Math.min(c.size * 0.12, (charRight(c) - c.x) * 0.3));
          page.createAnnotation('Redact').setRect(mupdf.Rect.transform([cx - h, cy - h, cx + h, cy + h], LV));
        }
      }
    }
    page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    // пишем со сдвигом
    const pg = doc.loadPage(i);
    let ops = 'BT\n';
    const used = new Map();
    for (const l of picked) {
      const WL = mcat(viewToW(pg), l.F);
      const LP = mcat(mupdf.Matrix.invert(l.F), FLIP);
      const ddx = WL[0] * dx + WL[2] * dy, ddy = WL[1] * dx + WL[3] * dy; // сдвиг в кадре строки
      const lin = [LP[0], LP[1], -LP[2], -LP[3]].map((v) => +v.toFixed(6)).join(' ');
      for (const c of inkOf(l)) {
        const f = fonts.get(c.font);
        used.set(f.key, f.ref);
        const [px, py] = xform(LP, c.x + ddx, c.y + ddy);
        const code = f.enc.all.get(c.c);
        ops += `/${f.key} ${+c.size.toFixed(3)} Tf ${(hscale(f, c) * 100).toFixed(1)} Tz ${(c.color ?? [0, 0, 0]).slice(0, 3).map((v) => +v.toFixed(4)).join(' ')} rg ${lin} ${px.toFixed(3)} ${py.toFixed(3)} Tm <${code.toString(16).padStart(f.enc.bytes * 2, '0')}> Tj\n`;
      }
    }
    ops += 'ET';
    const res = ownResources(doc, pg.getObject());
    let fd = res.get('Font');
    if (!fd.isDictionary()) { fd = doc.newDictionary(); res.put('Font', fd); }
    for (const [k, ref] of used) fd.put(k, ref);
    if (!placeContent(doc, pg, mark, ops)) appendContent(doc, pg, 'Font', [...used.keys()][0], [...used.values()][0], ops);
    return { lines: picked.length };
  });
}

// ---------- OCR: невидимый текстовый слой и правка скана ----------

export const OCR_FONT = 'PdfEdOcr'; // имя шрифта слоя: по нему правка узнаёт, что под текстом — скан

/**
 * Невидимый текст (режим 3 Tr) поверх скана: каждое слово — по рамке из OCR, ширина подогнана Tz.
 * ocr — из toOcrPayload(); fontData — TTF с кириллицей и латиницей (Liberation Sans).
 */
export function addOcrLayer(doc, i, ocr, fontData) {
  return op(doc, 'Распознать текст', () => {
    const page = doc.loadPage(i);
    const { font, ref } = getFont(doc, OCR_FONT, fontData);
    const key = 'F' + OCR_FONT;
    const s = ocr.scale, [ox, oy] = ocr.origin;
    let ops = 'BT 3 Tr\n';
    let n = 0;
    for (const ln of ocr.lines) {
      // высота строки у Tesseract — от верха прописных до низа выносных ≈ 0.874 кегля
      const size = Math.max(2, ln.rowHeight / s / 0.874);
      const bl = ln.baseline;
      for (const w of ln.words) {
        const gids = [...w.text].map((ch) => font.encodeCharacter(ch.codePointAt(0)));
        const x0 = ox + w.bbox.x0 / s, x1 = ox + w.bbox.x1 / s;
        const cx = (w.bbox.x0 + w.bbox.x1) / 2;
        const by = bl && bl.x1 !== bl.x0 ? bl.y0 + ((bl.y1 - bl.y0) * (cx - bl.x0)) / (bl.x1 - bl.x0) : (bl?.y0 ?? w.bbox.y1);
        const natW = gids.reduce((a, g) => a + font.advanceGlyph(g) * size, 0);
        const tz = natW > 0 ? Math.min(300, Math.max(30, ((x1 - x0) / natW) * 100)) : 100;
        ops += `/${key} ${size.toFixed(2)} Tf ${tz.toFixed(1)} Tz ${fmtM(uprightTextMatrix(page, x0, oy + by / s))} Tm <${gids.map(hex2).join('')}> Tj\n`;
        n++;
      }
    }
    ops += 'ET';
    if (n) appendContent(doc, page, 'Font', key, ref, ops);
    return { words: n };
  });
}

/** Цвет бумаги (по краю области) и чернил (самые тёмные точки внутри) на отрисованной странице. */
function sampleColors(page, r) {
  const s = 2;
  const bbox = [Math.floor(r[0] * s) - 4, Math.floor(r[1] * s) - 4, Math.ceil(r[2] * s) + 4, Math.ceil(r[3] * s) + 4];
  return scope((keep) => {
    const pix = keep(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false));
    pix.clear(255);
    const dev = keep(new mupdf.DrawDevice(mupdf.Matrix.identity, pix));
    page.run(dev, mupdf.Matrix.scale(s, s));
    dev.close();
    const w = pix.getWidth(), h = pix.getHeight(), st = pix.getStride(), n = pix.getNumberOfComponents();
    const px = pix.getPixels();
    const ring = [], inner = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = y * st + x * n;
      const c = [px[o], px[o + 1], px[o + 2]];
      c.l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
      (x < 4 || y < 4 || x >= w - 4 || y >= h - 4 ? ring : inner).push(c);
    }
    const med = (arr) => [0, 1, 2].map((k) => { const v = arr.map((c) => c[k]).sort((a, b) => a - b); return v[v.length >> 1] / 255; });
    ring.sort((a, b) => b.l - a.l);
    const bg = med(ring.slice(0, Math.max(1, Math.ceil(ring.length * 0.7)))); // светлая часть края — бумага
    inner.sort((a, b) => a.l - b.l);
    const dark = inner.slice(0, Math.max(1, Math.ceil(inner.length * 0.08)));
    let ink = med(dark);
    const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    if (lum(bg) - lum(ink) < 0.15) ink = [0, 0, 0]; // чернил почти нет — чёрный
    return { bg, ink };
  });
}

/**
 * Замена на скане (строка из OCR-слоя): закрашиваем старое слово цветом бумаги и пишем новое видимым
 * шрифтом цвета чернил. Если новое длиннее и упирается в соседа — переписываем остаток строки.
 */
function scanReplace(doc, i, page, line, lines, at, oldLen, newText, opts, LV, LP) {
  const cs = line.chars;
  const fb = pickFallback(opts.ocrFontStyle ?? 'Times', opts);
  if (!fb) return { ok: false, unsupported: true, note: 'для правки скана нужен запасной шрифт' };
  const f = getFont(doc, fb.name, fb.data);
  const key = 'F' + fb.name.replace(/[^A-Za-z0-9]/g, '');
  const size = cs[at].size;
  const nat = (str) => [...str].reduce((sum, ch) => sum + f.font.advanceGlyph(f.font.encodeCharacter(ch.codePointAt(0))) * size, 0);
  // слова строки (слой OCR: слова разделены промежутками)
  const words = [];
  let cur = null;
  cs.forEach((c, k) => {
    if (isSp(c)) { cur = null; return; }
    if (cur && c.x - charRight(cs[cur.b]) > size * 0.15) cur = null;
    if (!cur) words.push((cur = { a: k, b: k }));
    cur.b = k;
  });
  for (const w of words) { w.x0 = cs[w.a].x; w.x1 = charRight(cs[w.b]); w.text = cs.slice(w.a, w.b + 1).map((c) => c.c).join(''); }
  const end = at + oldLen - 1;
  const wa = words.findIndex((w) => w.b >= at), wb = words.findIndex((w) => w.b >= end);
  if (wa < 0 || wb < 0) return { ok: false, note: 'слово не найдено' };
  const S = cs.slice(words[wa].a, at).map((c) => c.c).join('') + newText + cs.slice(end + 1, words[wb].b + 1).map((c) => c.c).join('');
  // ширина букв скана относительно нашего шрифта — по всем словам строки
  const ratios = words.map((w) => (w.x1 - w.x0) / Math.max(0.01, nat(w.text))).filter((v) => v > 0.3 && v < 3).sort((a, b) => a - b);
  const hs = Math.min(1.6, Math.max(0.6, ratios[ratios.length >> 1] ?? 1));
  // правая граница: правое поле страницы считаем равным левому (у сканов текст редко доходит до края)
  const pageL = mupdf.Rect.transform(page.getBounds(), mcat(viewToW(page), line.F));
  const minLeft = Math.min(...lines.map(leftOf));
  const colRight = Math.max(Math.max(...lines.map(rightOf)) + 2, pageL[2] - Math.max(0, minLeft - pageL[0]));
  const oldX0 = words[wa].x0, oldX1 = words[wb].x1;
  const nextX0 = words[wb + 1]?.x0;
  const room = (nextX0 !== undefined ? nextX0 - size * 0.2 : colRight) - oldX0;
  const newParts = S.split(/(\s+)/).filter((t) => t && !/^\s+$/.test(t));
  const spaceW = nat(' ') * hs;
  const newW = newParts.reduce((sum, t) => sum + nat(t) * hs, 0) + spaceW * Math.max(0, newParts.length - 1);
  // Слова после правки: если ширина заметно изменилась, сдвигаем их ПИКСЕЛИ (вырезаем кусок скана
  // картинкой) — перенабор из OCR повторил бы ошибки распознавания. Иначе — только слово, при нужде сжимаем.
  const tail = words.slice(wb + 1);
  let delta = newW - (oldX1 - oldX0), sq = 1, mode = 'word';
  if (tail.length && Math.abs(delta) > size * 0.15) {
    if (tail.at(-1).x1 + delta <= colRight) mode = 'shift';
    else if (newW * 0.88 <= room) { sq = room / newW; delta = 0; }
    else return { ok: false, overflow: true, note: 'не помещается в строку скана — текст не изменён' };
  } else if (!tail.length && oldX0 + newW > colRight) {
    if (oldX0 + newW * 0.88 <= colRight) sq = (colRight - oldX0) / newW;
    else return { ok: false, overflow: true, note: 'не помещается в строку скана — текст не изменён' };
  } else if (tail.length && newW > room + 0.01) {
    sq = room / newW; // небольшое удлинение: слегка сжимаем, соседей не трогаем
  }
  if (mode !== 'shift') delta = 0;
  const top = line.y - size * 0.8, bot = line.y + size * 0.25, pad = size * 0.06;
  const lastX1 = mode === 'shift' ? tail.at(-1).x1 : oldX1;
  const fillR = [oldX0 - pad, top, Math.max(lastX1, oldX0 + newW * sq, lastX1 + delta) + pad, bot];
  const { bg, ink } = sampleColors(page, mupdf.Rect.transform([oldX0, top, oldX1, bot], LV));
  // кусок скана с хвостом строки (рендер до всех изменений)
  let tailImg = null;
  if (mode === 'shift') {
    const rL = [tail[0].x0 - pad, top, lastX1 + pad, bot];
    const rv = mupdf.Rect.transform(rL, LV);
    const sc = 300 / 72;
    const bbox = [Math.floor(rv[0] * sc), Math.floor(rv[1] * sc), Math.ceil(rv[2] * sc), Math.ceil(rv[3] * sc)];
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false);
    pix.clear(255);
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
    page.run(dev, mupdf.Matrix.scale(sc, sc));
    dev.close(); dev.destroy();
    const img = new mupdf.Image(pix);
    pix.destroy();
    const ref = embedFresh(doc, (tmp) => tmp.addImage(img));
    img.destroy();
    // сдвиг в экранных координатах
    const dv = [LV[0] * delta, LV[1] * delta];
    tailImg = { ref, rect: [bbox[0] / sc + dv[0], bbox[1] / sc + dv[1], bbox[2] / sc + dv[0], bbox[3] / sc + dv[1]] };
  }
  // шрифт невидимого слоя — чтобы переложить OCR-текст хвоста вместе с картинкой
  const ocrF = mode === 'shift' ? fontIndex(doc, page).pick(cs[tail[0].a].font, [...new Set(tail.flatMap((w) => cs.slice(w.a, w.b + 1).map((c) => c.c)))]) : null;
  if (mode === 'shift' && !ocrF) return { ok: false, unsupported: true, note: 'шрифт слоя OCR не найден' };
  // порядок чтения: на место первого заменяемого слова
  const mark = markAnchor(doc, page, xform(LP, cs[words[wa].a].x, cs[words[wa].a].y));
  // убираем невидимые буквы заменяемых (и сдвигаемых) слов — каждую маленькой площадкой
  const lastWord = mode === 'shift' ? words.length - 1 : wb;
  for (let k = words[wa].a; k <= words[lastWord].b; k++) {
    const c = cs[k];
    if (isSp(c)) continue;
    const cx = (c.x + charRight(c)) / 2, cy = c.y - c.size * 0.3, h = Math.max(0.3, Math.min(c.size * 0.12, (charRight(c) - c.x) * 0.3));
    page.createAnnotation('Redact').setRect(mupdf.Rect.transform([cx - h, cy - h, cx + h, cy + h], LV));
  }
  page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
  const pg = doc.loadPage(i);
  const res = ownResources(doc, pg.getObject());
  const dict = (k) => { let d = res.get(k); if (!d.isDictionary()) { d = doc.newDictionary(); res.put(k, d); } return d; };
  const P4 = [[fillR[0], fillR[1]], [fillR[2], fillR[1]], [fillR[2], fillR[3]], [fillR[0], fillR[3]]].map(([x, y]) => xform(LP, x, y).map((v) => v.toFixed(3)).join(' '));
  const col = (c) => c.map((v) => +v.toFixed(4)).join(' ');
  let ops = `${col(bg)} rg ${P4[0]} m ${P4[1]} l ${P4[2]} l ${P4[3]} l h f\n`;
  if (tailImg) {
    const name = 'Im' + Math.random().toString(36).slice(2, 8);
    dict('XObject').put(name, tailImg.ref);
    ops += `q ${fmtM(uprightImageMatrix(pg, tailImg.rect))} cm /${name} Do Q\n`;
  }
  ops += `BT 0 Tr ${col(ink)} rg\n`;
  const lin = [LP[0], LP[1], -LP[2], -LP[3]].map((v) => +v.toFixed(6)).join(' ');
  const put = (str, x, scaleX) => {
    const [px, py] = xform(LP, x, line.y);
    const gids = [...str].map((ch) => hex2(f.font.encodeCharacter(ch.codePointAt(0)))).join('');
    ops += `/${key} ${+size.toFixed(3)} Tf ${(scaleX * 100).toFixed(1)} Tz ${lin} ${px.toFixed(3)} ${py.toFixed(3)} Tm <${gids}> Tj\n`;
  };
  let x = oldX0;
  for (const t of newParts) { put(t, x, hs * sq); x += (nat(t) * hs + spaceW) * sq; }
  const endX = x - spaceW * sq;
  if (ocrF) {
    // невидимый текст хвоста — те же буквы, сдвинутые вместе с картинкой
    ops += '3 Tr\n';
    for (const w of tail) for (let k = w.a; k <= w.b; k++) {
      const c = cs[k];
      const code = ocrF.enc.all.get(c.c);
      if (code === undefined) continue;
      const nw = (ocrF.enc.width(code, c.c) / 1000) * c.size;
      const tz = nw > 0 ? Math.min(300, Math.max(30, ((charRight(c) - c.x) / nw) * 100)) : 100;
      const [px, py] = xform(LP, c.x + delta, c.y);
      ops += `/${ocrF.key} ${+c.size.toFixed(3)} Tf ${tz.toFixed(1)} Tz ${lin} ${px.toFixed(3)} ${py.toFixed(3)} Tm <${code.toString(16).padStart(ocrF.enc.bytes * 2, '0')}> Tj\n`;
    }
    dict('Font').put(ocrF.key, ocrF.ref);
  }
  ops += 'ET';
  dict('Font').put(key, f.ref);
  if (!placeContent(doc, pg, mark, ops)) appendContent(doc, pg, 'Font', key, f.ref, ops);
  return { ok: true, scan: true, mode, squeeze: +sq.toFixed(2), endX, bg: bg.map((v) => +v.toFixed(2)), ink: ink.map((v) => +v.toFixed(2)) };
}

// ---------- Аннотации и формы ----------

export function addAnnotation(doc, i, type, props) {
  return op(doc, 'Аннотация', () => {
    const page = doc.loadPage(i);
    const a = page.createAnnotation(type);
    if (props.rect) a.setRect(props.rect);
    // у FreeText setColor задаёт фон рамки, цвет текста идёт через DA (setDefaultAppearance)
    if (props.color && type !== 'FreeText') a.setColor(props.color);
    if (props.opacity != null) a.setOpacity(props.opacity);
    if (props.borderWidth != null) a.setBorderWidth(props.borderWidth);
    if (props.interiorColor) a.setInteriorColor(props.interiorColor);
    if (props.quads) a.setQuadPoints(props.quads);
    if (props.ink) a.setInkList(props.ink);
    if (props.contents) a.setContents(props.contents);
    if (props.font) a.setDefaultAppearance(props.font, props.size ?? 12, props.color ?? [0, 0, 0]);
    a.update();
  });
}

export function fillField(doc, name, value) {
  return op(doc, 'Заполнить поле', () => {
    for (let i = 0; i < doc.countPages(); i++) {
      for (const w of doc.loadPage(i).getWidgets()) {
        if (w.getName() === name) { w.setTextValue(value); w.update(); return true; }
      }
    }
    return false;
  });
}

/** Впечатать аннотации и поля в содержимое (их больше нельзя будет редактировать). */
export function flatten(doc) {
  op(doc, 'Впечатать аннотации и поля', () => doc.bake(true, true));
  // bake не обновляет уже открытые в памяти страницы: у них остаётся старый список
  // аннотаций и виджетов (рисуются дважды, кликаются "призраки"). Undo+redo заставляет
  // MuPDF синхронизировать открытые страницы; история правок при этом не меняется.
  undo(doc);
  redo(doc);
}

export function pageText(doc, i) {
  return read(doc, () => {
    const st = doc.loadPage(i).toStructuredText('preserve-whitespace');
    const t = st.asText();
    st.destroy();
    return t;
  });
}

// ---------- Шрифты документа: символ <-> код ----------
/*
 * Чтобы переложить строку, нужно записать исходные символы обратно теми же кодами того же шрифта,
 * а новые — по возможности тоже этим шрифтом. Кодировки в PDF бывают очень разные (ToUnicode,
 * WinAnsi, Differences, Identity-H...), поэтому карту "символ -> код" строит сам MuPDF:
 * шрифт копируется во временный документ, все его коды печатаются сеткой, и по результату
 * извлечения текста видно, какой символ MuPDF сопоставил каждому коду.
 */
const encoderCache = new WeakMap(); // doc -> Map(номер объекта шрифта -> encoder | null)

function objNum(ref) {
  try { return ref.isIndirect() ? ref.asIndirect() : null; } catch { return null; }
}

/** Ширины Type0 (/W, /DW) в 1/1000 em и список кодов, для которых ширина задана. */
function type0Widths(fo) {
  const desc = fo.get('DescendantFonts', 0);
  const dw = desc.get('DW');
  const def = dw.isNull() ? 1000 : dw.asNumber();
  const W = desc.get('W');
  const map = new Map();
  if (W.isArray()) {
    for (let k = 0; k < W.length;) {
      const first = W.get(k).asNumber();
      const nxt = W.get(k + 1);
      if (nxt.isArray()) { for (let j = 0; j < nxt.length; j++) map.set(first + j, nxt.get(j).asNumber()); k += 2; }
      else { const last = nxt.asNumber(), w = W.get(k + 2).asNumber(); for (let c = first; c <= last && c - first < 70000; c++) map.set(c, w); k += 3; }
    }
  }
  return { width: (c) => map.get(c) ?? def, codes: [...map.keys()] };
}

/** Коды, упомянутые в ToUnicode (для Type0 без /W). */
function toUnicodeCodes(fo) {
  const tu = fo.get('ToUnicode');
  if (tu.isNull()) return [];
  const s = tu.readStream().asString();
  const out = new Set();
  for (const b of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const m of b[1].matchAll(/<([0-9a-fA-F]+)>\s*</g)) out.add(parseInt(m[1], 16));
  for (const b of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    // запись bfrange — тройка: <начало> <конец> <назначение> или [<...> <...>]
    for (const m of b[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      for (let c = lo; c <= hi && c - lo < 70000; c++) out.add(c);
    }
  }
  return [...out];
}

/**
 * Кодировщик шрифта: { bytes, all: Map(символ->код), ok: Map(символ->код, глиф есть), width(code, ch) }.
 * null — шрифт не поддерживается (Type3, нестандартные CMap).
 */
function getEncoder(doc, ref) {
  let cache = encoderCache.get(doc);
  if (!cache) encoderCache.set(doc, (cache = new Map()));
  const num = objNum(ref);
  if (num !== null && cache.has(num)) return cache.get(num);
  let enc = null;
  try { enc = buildEncoder(ref.resolve()); } catch { enc = null; }
  if (num !== null) cache.set(num, enc);
  return enc;
}

function buildEncoder(fo) {
  const sub = fo.get('Subtype').asName();
  let bytes, codes, widthOf;
  if (sub === 'Type0') {
    const e = fo.get('Encoding');
    if (!e.isName() || e.asName() !== 'Identity-H') return null; // вертикальные и нестандартные CMap не поддерживаем
    bytes = 2;
    const w = type0Widths(fo);
    codes = [...new Set([...w.codes, ...toUnicodeCodes(fo)])].filter((c) => c >= 0 && c <= 0xffff);
    widthOf = (c) => w.width(c);
  } else if (sub === 'TrueType' || sub === 'Type1' || sub === 'MMType1') {
    bytes = 1;
    codes = [...Array(256).keys()];
    const widths = fo.get('Widths');
    const first = fo.get('FirstChar').isNull() ? 0 : fo.get('FirstChar').asNumber();
    if (widths.isArray()) {
      widthOf = (c) => { const k = c - first; return k >= 0 && k < widths.length ? widths.get(k).asNumber() : 0; };
    } else {
      // стандартные 14 шрифтов без /Widths: метрики встроенного шрифта MuPDF
      const base = fo.get('BaseFont').isNull() ? 'Helvetica' : fo.get('BaseFont').asName().replace(/^[A-Z]{6}\+/, '');
      let f14 = null;
      try { f14 = new mupdf.Font(base); } catch { f14 = new mupdf.Font('Helvetica'); }
      widthOf = (c, ch) => (ch ? f14.advanceGlyph(f14.encodeCharacter(ch.codePointAt(0))) * 1000 : 500);
    }
  } else if (sub === 'Type3') {
    // Type3: глифы — процедуры в /CharProcs, ширины в единицах глифа × FontMatrix
    bytes = 1;
    codes = [...Array(256).keys()];
    const widths = fo.get('Widths');
    const first = fo.get('FirstChar').isNull() ? 0 : fo.get('FirstChar').asNumber();
    const fm = fo.get('FontMatrix');
    const scale = fm.isArray() ? fm.get(0).asNumber() * 1000 : 1;
    // какие коды реально нарисованы: имя из /Encoding /Differences → есть ли в /CharProcs
    const procs = fo.get('CharProcs');
    const names = new Map();
    const diff = fo.get('Encoding').isDictionary() ? fo.get('Encoding').get('Differences') : null;
    if (diff && diff.isArray()) {
      let c = 0;
      for (let k = 0; k < diff.length; k++) {
        const v = diff.get(k);
        if (v.isNumber()) c = v.asNumber();
        else if (v.isName()) names.set(c++, v.asName());
      }
    }
    widthOf = (c) => {
      if (names.size && procs.isDictionary() && (!names.has(c) || procs.get(names.get(c)).isNull())) return 0;
      const k = c - first;
      return widths.isArray() && k >= 0 && k < widths.length ? widths.get(k).asNumber() * scale : 0;
    };
  } else {
    return null;
  }
  if (!codes.length) return null;

  // Печатаем все коды сеткой во временном документе и читаем, что распознал MuPDF.
  const tmp = new mupdf.PDFDocument();
  try {
    const fref = tmp.graftObject(fo);
    const res = tmp.newDictionary();
    const fd = tmp.newDictionary();
    fd.put('F', fref);
    res.put('Font', fd);
    const COLS = 100, STEP = 20;
    const rows = Math.ceil(codes.length / COLS);
    const H = rows * STEP + 40;
    let ops = 'BT /F 8 Tf\n';
    codes.forEach((c, k) => {
      ops += `1 0 0 1 ${10 + (k % COLS) * STEP} ${H - 20 - Math.floor(k / COLS) * STEP} Tm <${c.toString(16).padStart(bytes * 2, '0')}> Tj\n`;
    });
    ops += 'ET';
    tmp.insertPage(-1, tmp.addPage([0, 0, COLS * STEP + 20, H], 0, res, ops));
    const page = tmp.loadPage(0);
    const st = page.toStructuredText('preserve-whitespace,preserve-ligatures');
    const byCode = new Map();
    st.walk({
      onChar(ch, origin, font) {
        drop(font);
        const col = Math.round((origin[0] - 10) / STEP), row = Math.round((origin[1] - 20) / STEP);
        const k = row * COLS + col;
        if (k < 0 || k >= codes.length) return;
        byCode.set(codes[k], (byCode.get(codes[k]) ?? '') + ch);
      },
    });
    st.destroy();
    page.destroy();
    const all = new Map(), ok = new Map();
    for (const [code, str] of byCode) {
      if (str.length !== 1 || str === '�') continue; // лигатуры и неизвестные — мимо
      if (!all.has(str)) all.set(str, code);
      if (!ok.has(str) && widthOf(code, str) > 0) ok.set(str, code); // ширина 0 — глифа в подмножестве нет
    }
    // мягкий перенос MuPDF выдаёт только в конце строки, в сетке он теряется: берём его код из ToUnicode,
    // а если там нет — код дефиса (это тот же глиф)
    if (!all.has('\u00AD')) {
      const tu = fo.get('ToUnicode');
      const m = tu.isNull() ? null : tu.readStream().asString().match(/<([0-9a-fA-F]+)>\s*<00[aA][dD]>/);
      const code = m ? parseInt(m[1], 16) : all.get('-');
      if (code !== undefined) all.set('\u00AD', code);
    }
    return { bytes, all, ok, width: widthOf };
  } finally {
    tmp.destroy();
  }
}

/**
 * Все имена шрифта в PDF: BaseFont, BaseFont дочернего шрифта (у Type0 MuPDF берёт имя оттуда)
 * и FontName дескриптора. Нужны, когда имя, которое показывает MuPDF, не совпадает с BaseFont.
 */
function fontAliases(ref) {
  const out = new Set();
  const strip = (n) => n.replace(/^[A-Z]{6}\+/, '');
  try {
    const fo = ref.resolve();
    const add = (o, k) => { const v = o.get(k); if (v.isName()) out.add(strip(v.asName())); };
    add(fo, 'BaseFont');
    // у Type3 нет BaseFont — MuPDF называет его «Type3 (N 0 R)»
    if (fo.get('Subtype').asName() === 'Type3' && objNum(ref) !== null) out.add(`Type3 (${objNum(ref)} 0 R)`);
    let inner = fo;
    if (fo.get('Subtype').asName() === 'Type0') { inner = fo.get('DescendantFonts', 0); add(inner, 'BaseFont'); }
    const fd = inner.get('FontDescriptor');
    if (fd.isDictionary()) add(fd, 'FontName');
  } catch { /* битый шрифт */ }
  return out;
}

/** Все шрифты страницы, включая шрифты во вложенных Form XObject: имя -> [ссылки]. */
function fontIndex(doc, page) {
  const byName = new Map();
  const seen = new Set();
  const walk = (res) => {
    if (!res || res.isNull()) return;
    const fonts = res.get('Font');
    if (fonts.isDictionary()) fonts.forEach((ref) => {
      const fo = ref.resolve();
      const n = fo.get('BaseFont').isNull() ? '' : fo.get('BaseFont').asName();
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(ref);
    });
    const xo = res.get('XObject');
    if (xo.isDictionary()) xo.forEach((ref) => {
      const num = objNum(ref);
      if (num !== null) { if (seen.has(num)) return; seen.add(num); }
      const x = ref.resolve();
      if (x.get('Subtype').isName() && x.get('Subtype').asName() === 'Form') walk(x.get('Resources'));
    });
  };
  walk(page.getObject().getInheritable('Resources'));
  const allRefs = [...byName.values()].flat();
  return {
    /** шрифт с этим именем, который умеет закодировать все нужные символы */
    pick(name, chars) {
      const strip = (s) => s.replace(/^[A-Z]{6}\+/, '');
      let cands = byName.get(name) ?? [...byName.entries()].filter(([n]) => strip(n) === strip(name)).flatMap(([, v]) => v);
      // имя, которое показывает MuPDF, может отличаться от BaseFont (у Type0 оно берётся из дочернего шрифта)
      if (!cands.length) cands = allRefs.filter((ref) => fontAliases(ref).has(strip(name)));
      for (const ref of cands) {
        const enc = getEncoder(doc, ref);
        if (enc && chars.every((c) => enc.all.has(c))) return { ref, enc, key: 'RF' + (objNum(ref) ?? Math.random().toString(36).slice(2, 7)) };
      }
      return null;
    },
  };
}

/** Собственный словарь ресурсов страницы (если ресурсы наследуются — копируем, чтобы не потерять их). */
function ownResources(doc, pobj) {
  let res = pobj.get('Resources');
  if (res.isNull()) {
    const inh = pobj.getInheritable('Resources');
    res = doc.newDictionary();
    if (inh.isDictionary()) inh.forEach((v, k) => res.put(k, v));
    pobj.put('Resources', res);
  }
  return res;
}

// ---------- Замена с перекладкой строки (как в Acrobat) ----------

/** Все символы страницы, сгруппированные в визуальные строки по базовой линии. */
/**
 * Все символы страницы в пространстве W (неповёрнутая страница, Y вниз), сгруппированные
 * в строки по базовой линии. В W строки горизонтальны при любом /Rotate страницы.
 */
const IDENT = [1, 0, 0, 1, 0, 0];
function pageLines(page) {
  const chars = [];
  const W = viewToW(page);
  const st = page.toStructuredText('preserve-whitespace');
  const fontNames = new Map(); // кэш имён шрифтов по указателю, чтобы не плодить обёртки
  const rotated = []; // буквы вертикального письма (wmode 1) — их не правим (только сообщаем)
  const frames = new Map(); // угол -> кадр
  let frame = null, M = W;
  st.walk({
    beginLine(bbox, wmode, dir) {
      // направление строки в неповёрнутом пространстве страницы
      const dx = W[0] * dir[0] + W[2] * dir[1], dy = W[1] * dir[0] + W[3] * dir[1];
      if (wmode !== 0) { frame = null; return; }
      if (dx > 0.98 && Math.abs(dy) < 0.05) { frame = { ang: 0, F: IDENT }; M = W; return; }
      // повёрнутая строка: свой кадр L, в котором она горизонтальна (поворот на −угол)
      const ang = Math.round(Math.atan2(dy, dx) * 1800 / Math.PI) / 10;
      if (!frames.has(ang)) {
        const t = ang * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
        frames.set(ang, { ang, F: [c, -s, s, c, 0, 0] });
      }
      frame = frames.get(ang);
      M = mcat(W, frame.F);
    },
    onChar(c, origin, font, size, quad, color) {
      if (!frame) { drop(font); rotated.push({ c, quad }); return; }
      const [x, y] = xform(M, origin[0], origin[1]);
      const q = [];
      for (let k = 0; k < 8; k += 2) q.push(...xform(M, quad[k], quad[k + 1]));
      let name = fontNames.get(font.pointer);
      if (name === undefined) { name = font.getName(); fontNames.set(font.pointer, name); }
      drop(font);
      chars.push({ c, x, y, font: name, size, quad: q, color, fr: frame });
    },
  });
  st.destroy();
  const lines = [];
  for (const ch of chars) {
    let ln = lines.find((l) => l.fr === ch.fr && Math.abs(l.y - ch.y) < ch.size * 0.2);
    if (!ln) lines.push((ln = { y: ch.y, chars: [], fr: ch.fr }));
    ln.chars.push(ch);
  }
  for (const l of lines) l.chars.sort((a, b) => a.x - b.x);
  // Делим строки по большим промежуткам (больше кегля) на сегменты: ячейки таблиц, колонки,
  // табуляции. Каждый сегмент редактируется отдельно, соседи не сдвигаются.
  const segs = [];
  for (const l of lines) {
    let cur = null, lastInk = null;
    for (const ch of l.chars) {
      if (isSp(ch)) { if (cur) cur.chars.push(ch); continue; }
      if (cur && lastInk && ch.x - charRight(lastInk) > Math.max(ch.size, lastInk.size)) {
        while (cur.chars.length && isSp(cur.chars.at(-1))) cur.chars.pop();
        cur = null;
      }
      if (!cur) segs.push((cur = { y: l.y, chars: [], ang: l.fr.ang, F: l.fr.F }));
      cur.chars.push(ch);
      lastInk = ch;
    }
  }
  segs.rotated = rotated;
  return segs;
}

const isSp = (ch) => /\s/.test(ch.c);
const charRight = (ch) => Math.max(ch.quad[2], ch.quad[6]);
const inkOf = (l) => l.chars.filter((c) => !isSp(c));
const leftOf = (l) => inkOf(l)[0].x;
const rightOf = (l) => charRight(inkOf(l).at(-1));
const sizeOf = (l) => { const s = inkOf(l).map((c) => c.size).sort((a, b) => a - b); return s[s.length >> 1]; };
const firstWordWidth = (l) => {
  const ink = l.chars; let k = 0;
  while (k < ink.length && isSp(ink[k])) k++;
  const a = k; while (k + 1 < ink.length && !isSp(ink[k + 1])) k++;
  return charRight(ink[k]) - ink[a].x;
};

/** Правый край текстовой колонки около строки: самая широкая строка поблизости с похожим левым краем. */
function columnRight(lines, l) {
  const size = sizeOf(l), x = leftOf(l);
  let R = rightOf(l);
  for (const o of lines) {
    if (Math.abs(o.y - l.y) > size * 40 || Math.abs(leftOf(o) - x) > size * 4) continue;
    if (Math.abs(sizeOf(o) - size) > size * 0.15) continue;
    R = Math.max(R, rightOf(o));
  }
  return R;
}

/** b — продолжение абзаца после a (b — следующая строка ниже). */
function continuesParagraph(a, b, colR) {
  const size = sizeOf(a);
  const dy = b.y - a.y;
  if (dy < size * 0.9 || dy > size * 2.0) return false;
  if (Math.abs(sizeOf(b) - size) > size * 0.15) return false;
  if (rightOf(b) < leftOf(a) || leftOf(b) > rightOf(a)) return false; // нет перекрытия по горизонтали
  const la = leftOf(a), lb = leftOf(b);
  if (Math.abs(la - lb) > 2 && !(la > lb && la - lb <= size * 4)) return false; // допускаем красную строку у a
  // перенос был вынужденным: первое слово b не поместилось бы в конец a (до правого края колонки)
  return rightOf(a) + size * 0.25 + firstWordWidth(b) > colR - 0.5;
}

/** Абзац вокруг строки: строки сверху и снизу, связанные continuesParagraph. */
function paragraphOf(lines, line) {
  const others = lines.filter((l) => l !== line && inkOf(l).length);
  const below = (l) => others.filter((o) => o.y > l.y).sort((a, b) => a.y - b.y).find((o) => rightOf(o) > leftOf(l) && leftOf(o) < rightOf(l));
  const above = (l) => others.filter((o) => o.y < l.y).sort((a, b) => b.y - a.y).find((o) => rightOf(o) > leftOf(l) && leftOf(o) < rightOf(l));
  const colR = columnRight(lines, line);
  const block = [line];
  for (let a = above(line); a && continuesParagraph(a, block[0], colR); a = above(a)) block.unshift(a);
  for (let b = below(line); b && continuesParagraph(block.at(-1), b, colR); b = below(b)) block.push(b);
  const R = Math.max(...block.map(rightOf));
  const nonLast = block.slice(0, -1);
  const justified = nonLast.length >= 1 && nonLast.every((l) => Math.abs(rightOf(l) - R) < 1.5);
  return { block, R, justified };
}

/** Выравнивание сегмента по соседям сверху/снизу (колонки таблиц): left | right | center. */
function anchorOf(lines, line) {
  const l0 = leftOf(line), r0 = rightOf(line), size = sizeOf(line);
  let L = 0, Rr = 0, C = 0;
  for (const o of lines) {
    if (o === line || !inkOf(o).length || Math.abs(o.y - line.y) > size * 15 || Math.abs(o.y - line.y) < size * 0.5) continue;
    const lo = leftOf(o), ro = rightOf(o);
    if (ro < l0 || lo > r0) continue;
    if (Math.abs(lo - l0) < 1) L++;
    if (Math.abs(ro - r0) < 1) Rr++;
    if (Math.abs((lo + ro) / 2 - (l0 + r0) / 2) < 1) C++;
  }
  if (Rr > L && Rr >= C) return 'right';
  if (C > L && C > Rr) return 'center';
  return 'left';
}

/**
 * Запасной шрифт под стиль исходного: с засечками или без, жирный, курсив.
 * fonts: { serif: {regular, bold, italic, boldItalic}, sans: {...} } — байты TTF.
 * Liberation Serif/Sans метрически совместимы с Times New Roman/Arial.
 */
function pickFallback(fontName, opts) {
  if (!opts.fallbackFonts) return opts.fallbackFont ? { name: 'Fallback', data: opts.fallbackFont } : null;
  const n = fontName.replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy|semibold|demi|extrabold|,b\b/i.test(n);
  const italic = /italic|oblique|kursiv|,i\b/i.test(n);
  const sans = !/serif(?!.*sans)|times|georgia|cambria|garamond|book|roman|pt.?serif|bodoni|minion|palatino|baskerville|century|schoolbook|liberationserif|dejavuserif|notoserif/i.test(n)
    || /sans/i.test(n);
  const fam = sans ? 'sans' : 'serif';
  const style = bold && italic ? 'boldItalic' : bold ? 'bold' : italic ? 'italic' : 'regular';
  const data = opts.fallbackFonts[fam]?.[style] ?? opts.fallbackFonts[fam]?.regular ?? opts.fallbackFonts.serif.regular;
  return { name: `Fallback-${fam}-${style}`, data };
}

/**
 * Заменить текст, как это делает Acrobat:
 *  - строка делится на сегменты (ячейки таблиц, колонки) — правится только свой сегмент;
 *  - в строке абзаца по ширине пробелы пересчитываются, правый край остаётся на месте;
 *  - в остальных сегментах слова остаются на своих местах, сдвигаются только соседи правки,
 *    с учётом выравнивания колонки (вправо — числа в таблицах, по центру, влево);
 *  - если в строку не помещается — слова перетекают по строкам абзаца (перенос абзаца);
 *  - если и так не помещается — ничего не меняется, в отчёте overflow:true.
 * opts: fallbackFont, target {x,y} (точка на экране), ignoreCase, once, reflow (по умолчанию true).
 */
export function replaceInLine(doc, i, oldText, newText, opts = {}) {
  const norm = (str) => {
    if (!opts.ignoreCase) return str;
    const low = str.toLowerCase();
    return low.length === str.length ? low : str;
  };
  const needle = norm(oldText);
  const minSpace = opts.minSpace ?? 0.18;     // минимальный пробел при выключке, доля кегля
  const maxSqueeze = opts.maxSqueeze ?? 0.92; // насколько можно сжать новые буквы
  const report = [];
  return op(doc, 'Заменить текст', () => {
    const skip = new Set();
    const resumeAt = new Map(); // сегмент -> X, правее которого искать дальше
    const keyOf = (l) => `${l.ang}:${Math.round(l.y)}:${Math.round(leftOf(l))}`;
    for (let guard = 0; guard < 500; guard++) {
      const page = doc.loadPage(i);
      const allLines = pageLines(page).filter((l) => inkOf(l).length);

      // ---- где менять ----
      let line = null, at = -1;
      if (opts.target) {
        let best = Infinity, bestTy = 0;
        for (const l of allLines) {
          const [tx, ty] = xform(mcat(viewToW(page), l.F), opts.target.x, opts.target.y); // точка в кадре строки
          const str = norm(l.chars.map((c) => c.c).join(''));
          for (let k = str.indexOf(needle); k >= 0; k = str.indexOf(needle, k + 1)) {
            const dist = Math.abs(l.y - ty) * 10 + Math.abs(l.chars[k].x - tx);
            if (dist < best) { best = dist; line = l; at = k; bestTy = ty; }
          }
        }
        if (line && Math.abs(line.y - bestTy) > line.chars[at].size * 1.5) line = null;
        opts = { ...opts, once: true };
      } else {
        for (const l of allLines) {
          if (skip.has(keyOf(l))) continue;
          const str = norm(l.chars.map((c) => c.c).join(''));
          const after = resumeAt.get(`${l.ang}:${Math.round(l.y)}`) ?? -Infinity;
          for (let k = str.indexOf(needle); k >= 0; k = str.indexOf(needle, k + 1)) {
            if (l.chars[k].x >= after) { at = k; break; }
          }
          if (at >= 0) { line = l; break; }
        }
      }
      if (!line) break;
      // дальше всё — в кадре этой строки (у повёрнутого текста он повёрнут вместе со строкой)
      const lines = allLines.filter((l) => l.ang === line.ang);
      const WL = mcat(viewToW(page), line.F);              // экран -> кадр
      const LV = mcat(mupdf.Matrix.invert(line.F), wToView(page)); // кадр -> экран
      const LP = mcat(mupdf.Matrix.invert(line.F), FLIP);   // кадр -> PDF
      const pageW = mupdf.Rect.transform(page.getBounds(), WL);
      const cs = line.chars;
      const ref = cs[at];
      const lineKey = keyOf(line);
      const giveUp = (rec) => {
        report.push({ line: Math.round(line.y), ...rec });
        skip.add(lineKey);
      };

      // ---- строка из OCR-слоя: под ней картинка скана ----
      if (ref.font.includes(OCR_FONT)) {
        const r = scanReplace(doc, i, page, line, lines, at, oldText.length, newText, opts, LV, LP);
        const { ok, endX, ...rest } = r;
        report.push({ line: Math.round(line.y), ...rest });
        if (!ok) skip.add(lineKey);
        else resumeAt.set(`${line.ang}:${Math.round(line.y)}`, endX - 0.5);
        if (opts.once) break;
        continue;
      }

      // ---- шрифты (до вырезания: потом MuPDF может выкинуть их из ресурсов) ----
      const fx = fontIndex(doc, page);
      const fontCache = new Map();
      const fontFor = (name, need) => {
        const k = name + '\u0000' + [...new Set(need)].sort().join('');
        if (!fontCache.has(k)) fontCache.set(k, fx.pick(name, [...new Set(need)]));
        return fontCache.get(k);
      };
      const pf = fontFor(ref.font, cs.filter((c) => c.font === ref.font && !isSp(c)).map((c) => c.c));
      if (!pf) {
        giveUp({ unsupported: true, note: `шрифт «${ref.font}» этой строки не поддерживается — строка не изменена` });
        if (opts.once) break; continue;
      }
      const hexOf = (code, bytes) => code.toString(16).padStart(bytes * 2, '0');
      // Горизонтальный масштаб (Tz или сжатая матрица) и межбуквенный интервал (Tc) исходного текста:
      // ширина рамки буквы / ширина глифа в шрифте; шаг между буквами минус ширина рамки.
      const natural = (f, ch) => { const code = f.enc.all.get(ch.c); return code === undefined ? 0 : (f.enc.width(code, ch.c) / 1000) * ch.size; };
      const hscaleOf = (f, ch) => {
        const n = natural(f, ch);
        if (n <= 0) return 1;
        const h = (charRight(ch) - ch.x) / n;
        return h > 0.3 && h < 3 && Math.abs(h - 1) > 0.02 ? h : 1;
      };
      const median = (a) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
      const hsRef = median(cs.filter((c) => c.font === ref.font && !isSp(c)).map((c) => hscaleOf(pf, c))) || 1;
      const tcs = [];
      for (let k = 0; k + 1 < cs.length; k++) if (!isSp(cs[k]) && !isSp(cs[k + 1])) tcs.push(cs[k + 1].x - charRight(cs[k]));
      const tc = Math.abs(median(tcs)) > 0.05 ? median(tcs) : 0;
      const spaceCode = pf.enc.all.get(' ');
      const spaceW = spaceCode !== undefined && pf.enc.width(spaceCode, ' ') > 0 ? (pf.enc.width(spaceCode, ' ') / 1000) * ref.size : ref.size * 0.25;

      // ---- новые глифы: шрифтом документа, если в его подмножестве есть ВСЕ буквы слова;
      //      иначе всё слово — запасным шрифтом того же стиля (без смеси начертаний внутри слова) ----
      const glyphs = [];
      for (const part of newText.split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) { for (const _ of part) glyphs.push({ sp: true }); continue; }
        const chars = [...part];
        if (chars.every((ch) => pf.enc.ok.has(ch))) {
          for (const ch of chars) {
            const code = pf.enc.ok.get(ch);
            glyphs.push({ neu: { ch, res: pf.key, fref: pf.ref, hex: hexOf(code, pf.enc.bytes), hs: hsRef }, adv: (pf.enc.width(code, ch) / 1000) * ref.size * hsRef + tc });
          }
          continue;
        }
        const fb = pickFallback(ref.font, opts);
        if (!fb) throw new Error(`Нет символа в шрифте документа и не задан запасной шрифт`);
        const f = getFont(doc, fb.name, fb.data);
        const key = 'F' + fb.name.replace(/[^A-Za-z0-9]/g, '');
        for (const ch of chars) {
          const g = f.font.encodeCharacter(ch.codePointAt(0));
          glyphs.push({ neu: { ch, res: key, fref: f.ref, hex: hex2(g), hs: hsRef }, adv: f.font.advanceGlyph(g) * ref.size * hsRef + tc });
        }
      }

      // ---- слова строки после правки; у каждой буквы — её исходный шаг ----
      const endOld = at + oldText.length;
      const itemsOf = (chars, from, to, cut = -1) => {
        const out = [];
        for (let k = from; k < to; k++) {
          const ch = chars[k];
          if (isSp(ch)) { out.push({ sp: true }); continue; }
          const nx = chars[k + 1];
          const adv = nx && !isSp(nx) && k + 1 < to && k + 1 !== cut ? nx.x - ch.x : charRight(ch) - ch.x;
          out.push({ orig: ch, adv });
        }
        return out;
      };
      const toWords = (items, mark) => {
        const words = []; let cur = null;
        items.forEach((it, k) => {
          if (it.sp) { cur = null; return; }
          if (!cur) words.push((cur = { items: [], edit: false, x0: it.orig ? it.orig.x : null }));
          cur.items.push(it);
          if (mark && mark(k)) cur.edit = true;
        });
        for (const w of words) w.w = w.items.reduce((s, it) => s + it.adv, 0);
        return words;
      };
      const pre = itemsOf(cs, 0, at, at), post = itemsOf(cs, endOld, cs.length);
      const lineItemsNew = [...pre, ...glyphs, ...post];
      const nPre = pre.length, nNew = glyphs.length;
      const words = toWords(lineItemsNew, (k) => k >= nPre && k < nPre + nNew);
      // слова, приклеенные к правке (например «бумаги,» при замене «бумаги»), тоже «правленые»
      for (let k = 0; k < lineItemsNew.length; k++) {
        if (k === nPre - 1 && !lineItemsNew[k].sp && (nNew === 0 || !glyphs[0].sp)) words.find((w) => w.items.includes(lineItemsNew[k])).edit = true;
        if (k === nPre + nNew && !lineItemsNew[k]?.sp && (nNew === 0 || !glyphs.at(-1).sp)) { const w = words.find((ww) => ww.items.includes(lineItemsNew[k])); if (w) w.edit = true; }
      }

      let para = paragraphOf(lines, line);
      const left = leftOf(line), right = rightOf(line);
      const sameRow = lines.filter((o) => o !== line && Math.abs(o.y - line.y) < sizeOf(line) * 0.5);
      const prevSeg = sameRow.filter((o) => rightOf(o) <= left + 0.5).sort((a, b) => rightOf(b) - rightOf(a))[0];
      const nextSeg = sameRow.filter((o) => leftOf(o) >= right - 0.5).sort((a, b) => leftOf(a) - leftOf(b))[0];
      // две строки в ячейке/колонке с соседями по строке: «по ширине» не доказано (у одной строки правый
      // край всегда совпадает с самым правым) — считаем выравнивание влево
      if (para.justified && para.block.length === 2 && (prevSeg || nextSeg)) para = { ...para, justified: false };
      const isLastOfPara = para.block.at(-1) === line;
      const justifiedLine = para.justified && !isLastOfPara && words.length > 1;
      // правое поле страницы оцениваем симметрично левому (самый левый текст на странице)
      const marginL = Math.min(...lines.map(leftOf)) - pageW[0];
      let marginRight = Math.max(pageW[2] - Math.max(marginL, 0), ...lines.map(rightOf));
      if (line.ang !== 0) {
        // наклонная строка: граница — где её базовая линия (и верх букв) выходит за страницу, минус кегль
        const LW = mupdf.Matrix.invert(line.F);
        const pr = mupdf.Rect.transform(page.getBounds(), viewToW(page));
        const inside = (x, y) => { const [wx, wy] = xform(LW, x, y); return wx >= pr[0] && wx <= pr[2] && wy >= pr[1] && wy <= pr[3]; };
        let x = rightOf(line);
        while (x < rightOf(line) + 5000 && inside(x + 1, line.y) && inside(x + 1, line.y - sizeOf(line))) x += 1;
        marginRight = Math.max(rightOf(line), x - sizeOf(line));
      }
      const leftLimit = prevSeg ? rightOf(prevSeg) + 1.5 : pageW[0];
      const rightLimit = nextSeg ? leftOf(nextSeg) - 1.5 : (para.justified ? para.R + 0.5 : marginRight);

      // ---- раскладка в одну строку ----
      let placed = null; // [{word, x}]
      let squeeze = 1, mode;
      const scaleNew = (sq) => { for (const w of words) w.w = w.items.reduce((s, it) => s + it.adv * (it.neu ? sq : 1), 0); };
      for (let sq = 1; sq >= maxSqueeze - 1e-9 && !placed; sq = +(sq - 0.01).toFixed(2)) {
        scaleNew(sq);
        if (justifiedLine) {
          const total = words.reduce((s, w) => s + w.w, 0);
          const gap = (para.R - left - total) / (words.length - 1);
          if (gap >= minSpace * ref.size) {
            let x = left; placed = words.map((w) => { const p = { w, x }; x += w.w + gap; return p; });
            mode = 'justify'; squeeze = sq;
          }
          continue;
        }
        // слова стоят на своих местах; сдвигаются только те, что после правки (или до — при выравнивании вправо)
        const ei = words.findIndex((w) => w.edit), ej = words.length - 1 - [...words].reverse().findIndex((w) => w.edit);
        const editWords = ei >= 0 ? words.slice(ei, ej + 1) : [];
        const origStart = ei >= 0 ? (words[ei].x0 ?? ref.x) : ref.x;
        const lastOrigBeforePost = endOld - 1 >= 0 ? cs[Math.min(endOld, cs.length) - 1] : ref;
        let origEnd = charRight(lastOrigBeforePost);
        if (ej >= 0) { const lastIt = words[ej].items.filter((it) => it.orig).at(-1); if (lastIt && lastIt.orig.x > lastOrigBeforePost.x) origEnd = charRight(lastIt.orig); }
        const newW = editWords.reduce((s, w) => s + w.w, 0) + spaceW * Math.max(0, editWords.length - 1);
        const delta = newW - (origEnd - origStart);
        const anchor = anchorOf(lines, line);
        const shiftPre = anchor === 'right' ? -delta : anchor === 'center' ? -delta / 2 : 0;
        const shiftPost = anchor === 'right' ? 0 : anchor === 'center' ? delta / 2 : delta;
        const out = [];
        words.forEach((w, k) => { if (ei >= 0 && k < ei) out.push({ w, x: w.x0 + shiftPre }); });
        let x = origStart + shiftPre;
        for (const w of editWords) { out.push({ w, x }); x += w.w + spaceW; }
        words.forEach((w, k) => { if (ei < 0 || k > ej) out.push({ w, x: w.x0 + shiftPost }); });
        const L = Math.min(...out.map((p) => p.x)), R = Math.max(...out.map((p) => p.x + p.w.w));
        if (L >= leftLimit - 0.01 && R <= rightLimit + 0.01) { placed = out; mode = anchor; squeeze = sq; }
      }

      // ---- не влезло: перенос по абзацу ----
      let reflow = null;
      if (!placed && opts.reflow !== false && (justifiedLine || anchorOf(lines, line) === 'left')) {
        scaleNew(1);
        // картинки и графика на странице (в координатах W) — чтобы не налезть на них новыми строками
        const objects = () => listObjects(doc, i).filter((o) => o.type !== 'text').map((o) => mupdf.Rect.transform(o.bbox, WL));
        // знак переноса — тем же шрифтом, что и буква перед ним (мягкий перенос U+00AD, иначе «-»)
        const hyphen = (it) => {
          const src = it.orig ?? ref;
          const f = fontFor(src.font, [src.c ?? 'a']);
          if (!f) return null;
          const code = f.enc.ok.get('\u00AD') ?? f.enc.all.get('\u00AD') ?? f.enc.ok.get('-');
          if (code === undefined) return null;
          const ch = { c: '\u00AD', x: 0, y: src.y ?? ref.y, font: src.font, size: src.size ?? ref.size, color: src.color ?? ref.color, quad: [0, 0, 0, 0, 0, 0, 0, 0] };
          return { orig: ch, adv: (f.enc.width(code, '-') / 1000) * ch.size, lineY: it.lineY ?? line.y, hyph: true };
        };
        reflow = planReflow({ lines, para, line, words, spaceW, minSpace, itemsOf, toWords, objects, R: para.justified ? para.R : rightLimit, hyphen });
      }
      if (!placed && !reflow) {
        giveUp({ overflow: true, note: 'не помещается: в строке и в абзаце нет места — текст не изменён' });
        if (opts.once) break; continue;
      }

      // ---- шрифты всех переставляемых строк ----
      const rewritten = reflow ? reflow.lines : [line];
      let unsupported = null;
      const fontOfChar = new Map();
      for (const l of rewritten) for (const c of inkOf(l)) {
        if (fontOfChar.has(c.font)) continue;
        const need = rewritten.flatMap((ll) => inkOf(ll)).filter((cc) => cc.font === c.font).map((cc) => cc.c);
        const f = fontFor(c.font, need);
        if (!f) { unsupported = c.font; break; }
        fontOfChar.set(c.font, f);
      }
      if (unsupported) {
        giveUp({ unsupported: true, note: `шрифт «${unsupported}» не поддерживается — текст не изменён` });
        if (opts.once) break; continue;
      }

      // ---- метка порядка чтения: новый текст встанет в поток туда, где был старый ----
      const firstInk = inkOf(rewritten[0])[0];
      const mark = opts.keepOrder === false ? null : markAnchor(doc, page, firstInk && xform(LP, firstInk.x, firstInk.y));

      // ---- вырезаем старый текст ----
      for (const l of rewritten) {
        const q = l.chars;
        if (line.ang === 0) {
          const lx0 = Math.min(...q.map((c) => Math.min(c.quad[0], c.quad[4])));
          const ly0 = Math.min(...q.map((c) => Math.min(c.quad[1], c.quad[3])));
          const lx1 = Math.max(...q.map(charRight));
          const ly1 = Math.max(...q.map((c) => Math.max(c.quad[5], c.quad[7])));
          page.createAnnotation('Redact').setRect(mupdf.Rect.transform([lx0, ly0 + 0.5, lx1, ly1 - 0.5], LV));
        } else {
          // наклонная строка: прямоугольник вокруг неё зацепил бы соседей — вырезаем по маленькой
          // площадке в центре каждой буквы
          for (const c of q) {
            if (isSp(c)) continue;
            const cx = (c.x + charRight(c)) / 2, cy = c.y - c.size * 0.3, h = Math.max(0.3, Math.min(c.size * 0.12, (charRight(c) - c.x) * 0.3));
            page.createAnnotation('Redact').setRect(mupdf.Rect.transform([cx - h, cy - h, cx + h, cy + h], LV));
          }
        }
      }
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);

      // ---- пишем новый ----
      const pg = doc.loadPage(i);
      const fontsUsed = new Map();
      let ops = 'BT\n';
      let newEndX = null, newEndY = null;
      // ось строки и «верх» букв в PDF: (1,0) и (0,−1) кадра
      const tmLin = [LP[0], LP[1], -LP[2], -LP[3]].map((v) => +v.toFixed(6)).join(' ');
      const emitWord = (w, x, baseY, lineY0) => {
        for (const it of w.items) {
          let res, fref, hex, size, y, color, tz;
          if (it.orig) {
            const f = fontOfChar.get(it.orig.font);
            res = f.key; fref = f.ref; hex = hexOf(f.enc.all.get(it.orig.c), f.enc.bytes);
            size = it.orig.size; color = it.orig.color; tz = hscaleOf(f, it.orig) * 100;
            y = baseY + (it.orig.y - (it.lineY ?? lineY0)); // сдвиг индексов/степеней относительно СВОЕЙ строки
          } else {
            ({ res, fref, hex } = it.neu);
            size = ref.size; color = ref.color; tz = squeeze * (it.neu.hs ?? 1) * 100; y = baseY + (ref.y - line.y);
          }
          fontsUsed.set(res, fref);
          const [px, py] = xform(LP, x, y);
          ops += `/${res} ${+size.toFixed(3)} Tf ${tz.toFixed(1)} Tz ${(color ?? [0, 0, 0]).slice(0, 3).map((v) => +v.toFixed(4)).join(' ')} rg ${tmLin} ${px.toFixed(3)} ${py.toFixed(3)} Tm <${hex}> Tj\n`;
          x += it.adv * (it.neu ? squeeze : 1);
          if (it.neu) { newEndX = x; newEndY = baseY; }
        }
      };
      if (reflow) {
        for (const ln of reflow.layout) for (const p of ln.words) emitWord(p.w, p.x, ln.y, p.w.lineY ?? line.y);
      } else {
        for (const p of placed) emitWord(p.w, p.x, line.y, line.y);
      }
      ops += 'ET';
      const res = ownResources(doc, pg.getObject());
      let fd = res.get('Font');
      if (!fd.isDictionary()) { fd = doc.newDictionary(); res.put('Font', fd); }
      for (const [k, fref] of fontsUsed) fd.put(k, fref);
      const inPlace = placeContent(doc, pg, mark, ops);
      if (!inPlace) appendContent(doc, pg, 'Font', [...fontsUsed.keys()][0], [...fontsUsed.values()][0], ops);
      report.push(reflow
        ? { line: Math.round(line.y), reflowed: true, lines: reflow.layout.length, was: reflow.lines.length, inPlace }
        : { line: Math.round(line.y), mode, justified: mode === 'justify', squeeze: +squeeze.toFixed(2), overflow: false, inPlace });
      // продолжаем поиск правее конца вставки — на той строке, куда она попала (при переносе — на другой)
      resumeAt.set(`${line.ang}:${Math.round(newEndY ?? line.y)}`, (newEndX ?? ref.x) - 0.5);
      if (opts.once) break;
    }
    return report;
  });
}

// ---------- Переносы по слогам (русский, туркменский, латиница) ----------
const VOWELS = new Set([...'аеёиоуыэюяАЕЁИОУЫЭЮЯaeiouyäöüAEIOUYÄÖÜ']);
const SIGNS = new Set([...'ьъйЬЪЙ']);
const isLetter = (c) => /\p{L}/u.test(c);
/**
 * Допустимые места переноса в слове (индексы букв, перед которыми можно разорвать).
 * Упрощённые слоговые правила: V|CV, VC|CV, V|V, после ь/ъ/й; в каждой части ≥2 букв и есть гласная;
 * не отрываем ь/ъ/й от предыдущей буквы.
 */
function hyphenPoints(chars) {
  const out = [];
  const n = chars.length;
  const hasV = (x, y) => { for (let k = x; k < y; k++) if (VOWELS.has(chars[k])) return true; return false; };
  for (let i = 2; i <= n - 2; i++) {
    const a = chars[i - 1], b = chars[i], c = chars[i + 1] ?? '';
    if (!isLetter(a) || !isLetter(b) || SIGNS.has(b)) continue;
    if (!hasV(0, i) || !hasV(i, n)) continue;
    const av = VOWELS.has(a), bv = VOWELS.has(b), cv = VOWELS.has(c);
    const ok = SIGNS.has(a)            // поль-зо-ва-тель, той-ота
      || (av && bv)                    // ко-ор-ди-на-ция
      || (av && !bv && cv)             // со-вер-шен-ство
      || (!av && !bv);                 // мер-оп, пос-лед
    if (ok) out.push(i);
  }
  return out;
}

/**
 * Перенос по абзацу: слова от правленой строки до конца абзаца раскладываются заново.
 * Строки выше не трогаем. Можно добавить строки снизу, только если там пусто.
 */
/** Разрезать слово по месту переноса так, чтобы первая часть с «-» уложилась в room. */
function splitWord(w, room, hyphen) {
  const letters = w.items.map((it) => it.orig?.c ?? it.neu?.ch ?? '');
  // пунктуация по краям не участвует в слогах
  let a = 0, b = letters.length;
  while (a < b && !isLetter(letters[a])) a++;
  while (b > a && !isLetter(letters[b - 1])) b--;
  const pts = hyphenPoints(letters.slice(a, b)).map((p) => p + a).reverse(); // сначала самые длинные первые части
  for (const p of pts) {
    const head = w.items.slice(0, p);
    const h = hyphen(head.at(-1));
    if (!h) return null;
    const hw = head.reduce((sum, it) => sum + it.adv, 0) + h.adv;
    if (hw > room + 0.5) continue;
    const tail = w.items.slice(p);
    return [
      { ...w, items: [...head, h], w: hw },
      { ...w, items: tail, w: tail.reduce((sum, it) => sum + it.adv, 0), x0: null },
    ];
  }
  return null;
}

function planReflow({ lines, para, line, words, spaceW, minSpace, itemsOf, toWords, objects, R, hyphen }) {
  const idx = para.block.indexOf(line);
  const affected = para.block.slice(idx);
  // каждая буква помнит свою исходную строку (нужно, когда половины слова с разных строк)
  const tag = (ws, y) => { for (const w of ws) for (const it of w.items) if (it.lineY === undefined) it.lineY = y; return ws; };
  const all = [...tag(words, line.y)];
  for (const l of affected.slice(1)) {
    const ws = tag(toWords(itemsOf(l.chars, 0, l.chars.length)), l.y);
    // слово, разбитое переносом: «сло-» + «во» → «слово» (знак переноса убираем, строку переложим заново)
    const prev = all.at(-1), first = ws[0];
    const lastIt = prev?.items.at(-1);
    const firstCh = first?.items.find((it) => it.orig || it.neu);
    const firstC = firstCh?.orig?.c ?? firstCh?.neu?.ch ?? '';
    if (lastIt?.orig && /[-\u00AD\u2010]/.test(lastIt.orig.c) && /^[a-zа-яёçäňöşüýž]/.test(firstC)) {
      prev.items.pop();
      prev.items.push(...first.items);
      prev.w = prev.items.reduce((sum, it) => sum + it.adv, 0);
      prev.edit = prev.edit || first.edit;
      ws.shift();
    }
    all.push(...ws);
  }
  const leading = affected.length > 1 ? affected[1].y - affected[0].y
    : para.block.length > 1 ? para.block[1].y - para.block[0].y : sizeOf(line) * 1.2;
  const lastLeft = leftOf(affected.at(-1));
  const slotLeft = (k) => (k < affected.length ? leftOf(affected[k]) : (affected.length > 1 ? lastLeft : leftOf(para.block.at(-1))));
  const slotY = (k) => (k < affected.length ? affected[k].y : affected.at(-1).y + leading * (k - affected.length + 1));

  // жадная раскладка по строкам; в абзацах по ширине — с переносами, если без них пробелы слишком широкие
  const out = [];
  let k = 0, cur = [], width = 0;
  const queue = [...all];
  while (queue.length) {
    const w = queue.shift();
    const avail = R - slotLeft(k);
    const need = cur.length ? width + spaceW + w.w : w.w;
    if (need <= avail + 0.5) { cur.push(w); width = need; continue; }
    // не помещается: пробуем перенести часть слова
    if (para.justified && hyphen && cur.length) {
      const gapNoSplit = cur.length > 1 ? (avail - (width - spaceW * (cur.length - 1))) / (cur.length - 1) : Infinity;
      if (gapNoSplit > spaceW * 1.6) {
        const split = splitWord(w, avail - width - spaceW, hyphen);
        if (split) { cur.push(split[0]); out.push(cur); k++; cur = []; width = 0; queue.unshift(split[1]); continue; }
      }
    }
    if (w.w > avail + 0.5) {
      // слово шире колонки — только переносом
      const split = hyphen && splitWord(w, avail, hyphen);
      if (!split) return null;
      if (cur.length) { out.push(cur); k++; }
      out.push([split[0]]); k++; cur = []; width = 0; queue.unshift(split[1]); continue;
    }
    out.push(cur); k++; cur = [w]; width = w.w;
  }
  if (cur.length) out.push(cur);

  // лишние строки — только если ниже пусто (нет текста и объектов)
  if (out.length > affected.length) {
    const yTop = affected.at(-1).y + sizeOf(line) * 0.3;
    const yBot = slotY(out.length - 1) + sizeOf(line) * 0.3;
    const x0 = Math.min(...out.map((_, j) => slotLeft(j))), x1 = R;
    const busyText = lines.some((l) => !affected.includes(l) && l.y > yTop - sizeOf(l) && l.y - sizeOf(l) < yBot && rightOf(l) > x0 && leftOf(l) < x1);
    if (busyText) return null;
    const yTopBox = affected.at(-1).y + sizeOf(line) * 0.3, yBotBox = yBot;
    // фоновые рамки/заливки страницы (больше половины страницы) не считаем помехой
    const busyObj = objects().some((r) => r[3] > yTopBox && r[1] < yBotBox && r[2] > x0 && r[0] < x1 && (r[2] - r[0]) < (x1 - x0) * 3);
    if (busyObj) return null;
  }
  const layout = out.map((ws, j) => {
    const lastLine = j === out.length - 1;
    const left = slotLeft(j);
    const total = ws.reduce((s, w) => s + w.w, 0);
    let gap = spaceW;
    if (para.justified && !lastLine && ws.length > 1) gap = Math.max(minSpace * sizeOf(line), (R - left - total) / (ws.length - 1));
    let x = left;
    return { y: slotY(j), words: ws.map((w) => { const p = { w, x }; x += w.w + gap; return p; }) };
  });
  return { layout, lines: affected };
}

// ---------- Помощники для интерфейса ----------

export function pageInfo(doc) {
  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    const b = page.getBounds();
    pages.push({ w: b[2] - b[0], h: b[3] - b[1], x0: b[0], y0: b[1] });
    page.destroy();
  }
  return { pages, canUndo: doc.canUndo(), canRedo: doc.canRedo() };
}

const inRect = (r, x, y, pad = 0) => x >= r[0] - pad && x <= r[2] + pad && y >= r[1] - pad && y <= r[3] + pad;
const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);

/** Самый маленький объект под точкой (так клик попадает в то, что "сверху" по смыслу). */
export function hitTest(doc, i, x, y) {
  return read(doc, () => {
    const objs = listObjects(doc, i).filter((o) => inRect(o.bbox, x, y, o.type === 'path' ? 3 : 0));
    objs.sort((a, b) => area(a.bbox) - area(b.bbox));
    return objs[0] ?? null;
  });
}

/** Слово под точкой: текст, рамка, строка. */
export function wordAt(doc, i, x, y) {
  return read(doc, () => { // x, y — точка на экране
    const page = doc.loadPage(i);
    const lines = pageLines(page);
    const rot = lines.rotated.find((r) => inRect(quadRect(r.quad), x, y, 1));
    if (rot) return { rotated: true, text: rot.c, rect: quadRect(rot.quad) };
    const vx = x, vy = y;
    for (const l of lines) {
      [x, y] = xform(mcat(viewToW(page), l.F), vx, vy); // точка в кадре строки
      const back = mcat(mupdf.Matrix.invert(l.F), wToView(page));
      // сначала ищем букву точно под курсором, потом с допуском; пробелы не считаются
      let k = l.chars.findIndex((c) => !isSp(c) && inRect(quadRect(c.quad), x, y, 0));
      if (k < 0) k = l.chars.findIndex((c) => !isSp(c) && inRect(quadRect(c.quad), x, y, 1.5));
      if (k < 0) continue;
      let a = k, b = k;
      const wordCh = (c) => !isSp(c) && !/[.,;:!?…«»"()–—]/.test(c.c);
      while (a > 0 && wordCh(l.chars[a - 1])) a--;
      while (b < l.chars.length - 1 && wordCh(l.chars[b + 1])) b++;
      if (!wordCh(l.chars[k])) { a = b = k; }
      const cs = l.chars.slice(a, b + 1);
      const [ox, oy] = xform(back, cs[0].x, l.y);
      return {
        text: cs.map((c) => c.c).join(''),
        rect: mupdf.Rect.transform(unionAll(cs.map((c) => quadRect(c.quad))), back), // для экрана
        x: ox, y: oy, // точка начала слова на экране (передаётся обратно как target)
        size: cs[0].size,
        angle: l.ang ? -l.ang : 0, // наклон строки против часовой, градусы (0 — обычный текст)
      };
    }
    return null;
  });
}

/** Выделение текста протяжкой: строка текста и рамки по строкам. */
export function selectText(doc, i, p, q) {
  return read(doc, () => {
    const page = doc.loadPage(i);
    const st = page.toStructuredText('preserve-whitespace');
    const quads = st.highlight(p, q);
    const text = st.copy(p, q);
    st.destroy();
    return { text, quads, rects: quads.map(quadRect) };
  });
}

function quadRect(q) {
  return [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
}
function unionAll(rs) {
  return [Math.min(...rs.map((r) => r[0])), Math.min(...rs.map((r) => r[1])), Math.max(...rs.map((r) => r[2])), Math.max(...rs.map((r) => r[3]))];
}

export function listAnnotations(doc, i) {
  return read(doc, () => {
    const page = doc.loadPage(i);
    return page.getAnnotations().map((a, idx) => ({
      idx, type: a.getType(), rect: a.getBounds(),
      contents: (() => { try { return a.getContents(); } catch { return ''; } })(),
    }));
  });
}

export function deleteAnnotation(doc, i, idx) {
  return op(doc, 'Удалить аннотацию', () => {
    const page = doc.loadPage(i);
    page.deleteAnnotation(page.getAnnotations()[idx]);
  });
}

export function moveAnnotation(doc, i, idx, dx, dy) {
  return op(doc, 'Переместить аннотацию', () => {
    const page = doc.loadPage(i);
    const a = page.getAnnotations()[idx];
    const r = a.getRect();
    a.setRect([r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy]);
    a.update();
  });
}

export function listWidgets(doc, i) {
  return read(doc, () => {
    const page = doc.loadPage(i);
    return page.getWidgets().map((w, idx) => {
      const type = w.getFieldType();
      const out = { idx, name: w.getName(), type, rect: w.getBounds(), value: w.getValue(), readOnly: w.isReadOnly() };
      if (type === 'combobox' || type === 'listbox') out.options = w.getOptions();
      if (type === 'text') out.multiline = w.isMultiline();
      return out;
    });
  });
}

export function setWidgetValue(doc, i, idx, value) {
  return op(doc, 'Заполнить поле', () => {
    const w = doc.loadPage(i).getWidgets()[idx];
    const t = w.getFieldType();
    if (t === 'checkbox' || t === 'radiobutton') w.toggle();
    else if (t === 'combobox' || t === 'listbox') w.setChoiceValue(value);
    else w.setTextValue(value);
    w.update();
  });
}

export function deletePages(doc, indices) {
  return op(doc, 'Удалить страницы', () => {
    [...indices].sort((a, b) => b - a).forEach((k) => doc.deletePage(k));
  });
}

export function rotatePages(doc, indices, delta) {
  return op(doc, 'Повернуть страницы', () => {
    for (const i of indices) {
      const obj = doc.findPage(i);
      const cur = obj.getInheritable('Rotate');
      obj.put('Rotate', ((((cur.isNull() ? 0 : cur.asNumber()) + delta) % 360) + 360) % 360);
    }
  });
}

export function imageSize(bytes) {
  const img = new mupdf.Image(bytes);
  const r = [img.getWidth(), img.getHeight()];
  img.destroy();
  return r;
}

