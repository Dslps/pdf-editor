import React, { useCallback, useEffect, useRef, useState } from 'react';
import InlineEditor from './InlineEditor.jsx';
import { hexToRgb, normRect, pickFile, readBytes, rectStyle } from '../util.js';

const MOVABLE_ANNOTS = new Set(['Square', 'Circle', 'FreeText', 'Text', 'Stamp', 'Line']);
const MOVABLE_OBJECTS = new Set(['image', 'path', 'text']); // перетаскиваются инструментом «Выделение»
const RECT_TOOLS = new Set(['erase', 'rect', 'ellipse', 'freetext']);

export default function PageView({ index, page, top, ctx }) {
  const { pdf, apply, query, notify, zoom, tool, opts, version, selected, setSelected, search } = ctx;
  const canvasRef = useRef(null);
  const wrapRef = useRef(null);
  const overlayRef = useRef(null);
  const [visible, setVisible] = useState(false);
  const [annots, setAnnots] = useState([]);
  const [widgets, setWidgets] = useState([]);
  const [hover, setHover] = useState(null);
  const [drag, setDragState] = useState(null);
  const dragRef = useRef(null);
  const setDrag = (d) => { dragRef.current = typeof d === 'function' ? d(dragRef.current) : d; setDragState(dragRef.current); };
  const [textSel, setTextSel] = useState(null); // { rects, text, start, end }
  const [editor, setEditorState] = useState(null);
  const editorValue = useRef(null); // текущее значение в открытом редакторе
  const setEditor = (ed) => { editorValue.current = ed ? ed.value : null; setEditorState(ed); };
  const [renderError, setRenderError] = useState(null);
  const hoverTimer = useRef(0);

  const W = page.w * zoom, H = page.h * zoom;
  // точки страницы <-> пиксели оверлея (с учётом смещения page box)
  const toPage = (e) => {
    const r = overlayRef.current.getBoundingClientRect();
    return [(e.clientX - r.left) / zoom + page.x0, (e.clientY - r.top) / zoom + page.y0];
  };
  const view = (rc) => [rc[0] - page.x0, rc[1] - page.y0, rc[2] - page.x0, rc[3] - page.y0];

  // ---------- ленивый рендер ----------
  useEffect(() => {
    const io = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting), { rootMargin: '800px 0px' });
    io.observe(wrapRef.current);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const c = canvasRef.current;
    if (!visible) { // освобождаем память невидимых страниц
      c.width = 0; c.height = 0;
      delete wrapRef.current.dataset.rendered;
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      // предел ~16 млн пикселей на страницу: при большом масштабе/HiDPI/листах A0 иначе сотни МБ на страницу
      const MAX_PX = 16e6;
      const want = zoom * (window.devicePixelRatio || 1);
      const scale = Math.min(want, Math.sqrt(MAX_PX / (page.w * page.h)));
      pdf.call('render', index, scale).then(({ width, height, data }) => {
        if (!alive) return;
        c.width = width; c.height = height;
        c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
        if (wrapRef.current) wrapRef.current.dataset.rendered = `${version}:${zoom}`;
        setRenderError(null);
      }).catch((err) => { if (alive) setRenderError(err.message); });
    }, 30);
    return () => { alive = false; clearTimeout(t); };
  }, [visible, version, zoom, index, pdf, page.w, page.h]);

  // аннотации / поля для выбранных инструментов
  useEffect(() => {
    if (!visible) return;
    if (tool === 'select') query('annotations', index).then(setAnnots).catch(() => {});
    if (tool === 'form') query('widgets', index).then(setWidgets).catch(() => {});
  }, [visible, version, tool, index, query]);

  useEffect(() => { setEditor(null); setTextSel(null); setHover(null); }, [tool, version]);

  // ---------- указатель ----------
  const onPointerDown = async (e) => {
    // свои жесты обрабатываем сами: без этого браузер на mousedown уводит фокус
    // из только что открытого поля ввода
    e.preventDefault();
    if (editor) { commit(editorValue.current ?? editor.value); return; } // клик мимо = применить, как в Word/Acrobat
    if (e.button !== 0) return;
    const p = toPage(e);
    overlayRef.current.setPointerCapture(e.pointerId);

    if (tool === 'select') {
      const sel = selected && selected.page === index ? selected : null;
      const box = sel && (sel.kind === 'annot' ? sel.data.rect : sel.data.bbox);
      const movable = sel && (sel.kind === 'annot' ? MOVABLE_ANNOTS.has(sel.data.type) : MOVABLE_OBJECTS.has(sel.data.type));
      if (box && movable && p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3]) {
        setDrag({ kind: 'move', start: p, cur: p, target: sel });
        return;
      }
      setDrag({ kind: 'pending', start: p, cur: p });
      const a = annots.find((x) => p[0] >= x.rect[0] && p[0] <= x.rect[2] && p[1] >= x.rect[1] && p[1] <= x.rect[3]);
      let target = null;
      if (a) target = { page: index, kind: 'annot', data: a };
      else {
        const o = await query('hitTest', index, p[0], p[1]);
        // Shift — весь текстовый блок (абзац), а не одна строка
        if (o) target = { page: index, kind: 'object', data: o.type === 'text' && e.shiftKey && o.block ? { ...o, bbox: o.block, isBlock: true } : o };
      }
      setSelected(target);
      // если кнопку ещё держат — сразу начинаем перенос
      const canMove = target && (target.kind === 'annot' ? MOVABLE_ANNOTS.has(target.data.type) : MOVABLE_OBJECTS.has(target.data.type));
      if (dragRef.current?.kind === 'pending') setDrag(canMove ? { ...dragRef.current, kind: 'move', target } : null);
      return;
    }
    if (tool === 'text' || tool === 'highlight') { setDrag({ kind: 'textsel', start: p, cur: p }); setTextSel(null); return; }
    if (RECT_TOOLS.has(tool)) { setDrag({ kind: 'rect', start: p, cur: p }); return; }
    if (tool === 'ink') { setDrag({ kind: 'ink', points: [p] }); return; }
    if (tool === 'addText') { setEditor({ mode: 'addText', x: p[0], y: p[1], value: '', size: opts.fontSize }); return; }
    if (tool === 'note') { setEditor({ mode: 'note', x: p[0], y: p[1], value: '' }); return; }
    if (tool === 'image') { insertImageAt(p); return; }
    if (tool === 'form') {
      const w = widgets.find((x) => p[0] >= x.rect[0] && p[0] <= x.rect[2] && p[1] >= x.rect[1] && p[1] <= x.rect[3]);
      if (!w) return;
      if (w.type === 'checkbox' || w.type === 'radiobutton') { await apply('setWidget', index, w.idx, ''); return; }
      if (w.type === 'signature' || w.type === 'button') { notify('Этот тип поля не редактируется'); return; }
      if (w.readOnly) { notify('Поле только для чтения'); return; }
      setEditor({ mode: 'widget', widget: w, x: w.rect[0], y: w.rect[1], value: w.value ?? '' });
    }
  };

  const lastSelQuery = useRef(0);
  const onPointerMove = (e) => {
    const p = toPage(e);
    const d = dragRef.current;
    if (!d) {
      if (tool === 'select') {
        clearTimeout(hoverTimer.current);
        hoverTimer.current = setTimeout(async () => {
          const a = annots.find((x) => p[0] >= x.rect[0] && p[0] <= x.rect[2] && p[1] >= x.rect[1] && p[1] <= x.rect[3]);
          if (a) return setHover({ rect: a.rect, label: 'аннотация ' + a.type });
          const o = await query('hitTest', index, p[0], p[1]).catch(() => null);
          setHover(o ? { rect: o.bbox, label: { image: 'картинка', path: 'графика', text: 'текст (Shift+клик — весь абзац)' }[o.type] } : null);
        }, 60);
      }
      return;
    }
    if (d.kind === 'ink') { setDrag({ ...d, points: [...d.points, p] }); return; }
    setDrag({ ...d, cur: p });
    if (d.kind === 'textsel') {
      const now = performance.now();
      if (now - lastSelQuery.current < 50) return;
      lastSelQuery.current = now;
      query('selectText', index, d.start, p).then((r) => setTextSel({ ...r, start: d.start, end: p })).catch(() => {});
    }
  };

  const onPointerUp = async (e) => {
    const d = dragRef.current;
    setDrag(null);
    if (!d) return;
    const p = toPage(e);
    const dist = Math.hypot(p[0] - d.start?.[0], p[1] - d.start?.[1]);

    if (d.kind === 'move') {
      const dx = p[0] - d.start[0], dy = p[1] - d.start[1];
      if (Math.hypot(dx, dy) < 2) return;
      if (d.target.kind === 'annot') await apply('moveAnnotation', index, d.target.data.idx, dx, dy);
      else await apply('moveObject', index, d.target.data, dx, dy);
      return;
    }
    if (d.kind === 'textsel') {
      if (tool === 'text') {
        if (dist < 3) {
          const w = await query('wordAt', index, p[0], p[1]);
          setTextSel(null);
          if (w?.rotated) {
            notify('Вертикальное письмо (столбцами) не редактируется — его можно стереть ластиком и добавить новый', 'error');
            return;
          }
          if (!w) {
            const anyText = (await query('selectText', index, [page.x0, page.y0], [page.x0 + page.w, page.y0 + page.h])).text.trim();
            notify(anyText ? 'Под курсором нет текста — кликните по слову' : 'На этой странице нет текстового слоя (похоже на скан) — нажмите «OCR» на панели, после распознавания текст можно будет править', 'error');
            return;
          }
          setEditor({ mode: 'replace', orig: w.text, value: w.text, rect: w.rect, size: w.size, target: { x: w.x, y: w.y }, x: w.rect[0], y: w.rect[1] });
          return;
        }
        const r = await query('selectText', index, d.start, p);
        const text = r.text.trim();
        if (!text) { setTextSel(null); return; }
        if (text.includes('\n') || r.rects.length > 1) {
          setTextSel(null);
          notify('Правка текста работает в пределах одной строки. Выделите фрагмент внутри строки.', 'error');
          return;
        }
        const rc = r.rects[0];
        setTextSel({ ...r });
        // центр выделения лежит на нужной строке при любом повороте страницы
        const cx = (rc[0] + rc[2]) / 2, cy = (rc[1] + rc[3]) / 2;
        const size = Math.min(rc[2] - rc[0], rc[3] - rc[1]) / 1.15;
        setEditor({ mode: 'replace', orig: text, value: text, rect: rc, size, target: { x: cx, y: cy }, x: rc[0], y: rc[1] });
        return;
      }
      // маркер
      const r = await query('selectText', index, d.start, p);
      setTextSel(null);
      if (r.quads.length) await apply('addAnnotation', index, 'Highlight', { quads: r.quads, color: hexToRgb(opts.hlColor), opacity: 0.5 });
      return;
    }
    if (d.kind === 'ink') {
      if (d.points.length > 1) await apply('addAnnotation', index, 'Ink', { ink: [d.points], color: hexToRgb(opts.color) });
      return;
    }
    if (d.kind === 'rect') {
      const rc = normRect(d.start, p);
      const tiny = rc[2] - rc[0] < 4 || rc[3] - rc[1] < 4;
      if (tool === 'freetext') {
        const size = opts.fontSize;
        const r2 = tiny ? [rc[0], rc[1], rc[0] + 220, rc[1] + size * 1.6] : rc;
        setEditor({ mode: 'freetext', rect: r2, x: r2[0], y: r2[1], value: '', size });
        return;
      }
      if (tiny) return;
      if (tool === 'erase') {
        if (!Object.values(opts.erase).some(Boolean)) return notify('Отметьте, что удалять: текст, картинки или графику', 'error');
        await apply('deleteInRect', index, rc, opts.erase);
      }
      if (tool === 'rect') await apply('addAnnotation', index, 'Square', { rect: rc, color: hexToRgb(opts.color) });
      if (tool === 'ellipse') await apply('addAnnotation', index, 'Circle', { rect: rc, color: hexToRgb(opts.color) });
    }
  };

  const insertImageAt = async (p) => {
    const f = await pickFile('image/png,image/jpeg');
    if (!f) return;
    const bytes = await readBytes(f);
    const [iw, ih] = await query('imageSize', bytes);
    const w = Math.min(200, page.w - (p[0] - page.x0) - 10, iw);
    const h = (w * ih) / iw;
    await apply('insertImage', index, [p[0], p[1], p[0] + w, p[1] + h], bytes);
  };

  // ---------- редактор ----------
  const commit = useCallback(async (value) => {
    const ed = editor;
    setEditor(null);
    setTextSel(null);
    if (!ed) return;
    const color = hexToRgb(opts.color);
    if (ed.mode === 'replace') {
      if (value === ed.orig) return;
      if (!value) {
        await apply('deleteInRect', index, ed.rect, { text: true });
        return;
      }
      const r = await apply('replaceText', index, ed.orig, value, ed.target);
      if (!r.report.length) notify('Не удалось найти этот фрагмент для замены', 'error');
      else if (r.report[0].overflow) notify('Новый текст не помещается в строку. Сократите его (перенос абзаца пока не поддерживается).', 'error');
      else if (r.report[0].unsupported) notify('Шрифт этой строки не поддерживается для правки (например, Type3). Можно стереть текст ластиком и добавить новый.', 'error');
      return;
    }
    if (!value.trim()) return;
    if (ed.mode === 'addText') await apply('insertText', index, { x: ed.x, y: ed.y + ed.size * 0.85, text: value, size: ed.size, color });
    if (ed.mode === 'freetext') {
      const lines = value.split('\n').length;
      const rc = [...ed.rect];
      rc[3] = Math.max(rc[3], rc[1] + lines * ed.size * 1.3 + 6);
      await apply('addAnnotation', index, 'FreeText', { rect: rc, contents: value, font: 'Helv', size: ed.size, color });
    }
    if (ed.mode === 'note') await apply('addAnnotation', index, 'Text', { rect: [ed.x, ed.y, ed.x + 20, ed.y + 20], contents: value, color });
    if (ed.mode === 'widget') await apply('setWidget', index, ed.widget.idx, value);
  }, [editor, opts.color, apply, index, notify]);

  // ---------- отрисовка ----------
  const hits = search.hits.filter((h) => h.page === index);
  const curHit = search.hits[search.idx];
  const sel = selected && selected.page === index ? selected : null;
  const selBox = sel && (sel.kind === 'annot' ? sel.data.rect : sel.data.bbox);
  const moveD = drag?.kind === 'move' ? [drag.cur[0] - drag.start[0], drag.cur[1] - drag.start[1]] : [0, 0];

  return (
    // по центру, если страница уже окна; иначе от левого края с отступом (и горизонтальная прокрутка)
    <div ref={wrapRef} className="page" style={{ top, left: `max(16px, calc(50% - ${W / 2}px))`, width: W, height: H }} data-index={index}>
      <canvas ref={canvasRef} style={{ width: W, height: H }} />
      {renderError && <div className="render-error">Не удалось отрисовать страницу {index + 1}: {renderError}</div>}
      <div
        ref={overlayRef}
        className={`overlay tool-${tool}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => !dragRef.current && setHover(null)}
      >
        {hits.map((h, k) => (
          <div key={k} className={`hit ${curHit === h ? 'current' : ''}`} style={rectStyle(view(h.rect), zoom)} />
        ))}
        {textSel?.rects.map((r, k) => (
          <div key={k} className="textsel" style={{ ...rectStyle(view(r), zoom), ...(tool === 'highlight' ? { background: opts.hlColor, opacity: 0.45 } : {}) }} />
        ))}
        {tool === 'form' && widgets.map((w) => (
          <div key={w.idx} className="widget" style={rectStyle(view(w.rect), zoom)} title={`${w.name} (${w.type})`} />
        ))}
        {hover && !drag && (!selBox || hover.rect.join() !== selBox.join()) && (
          <div className="hover" style={rectStyle(view(hover.rect), zoom)}><span>{hover.label}</span></div>
        )}
        {selBox && (
          <div className="selbox" style={rectStyle(view([selBox[0] + moveD[0], selBox[1] + moveD[1], selBox[2] + moveD[0], selBox[3] + moveD[1]]), zoom)}>
            <span>{sel.kind === 'annot' ? 'аннотация' : { image: 'картинка', path: 'графика', text: 'текст' }[sel.data.type]}</span>
          </div>
        )}
        {drag?.kind === 'rect' && (
          <div className={`dragrect ${tool}`} style={{ ...rectStyle(view(normRect(drag.start, drag.cur)), zoom), borderColor: tool === 'erase' ? undefined : opts.color }} />
        )}
        {drag?.kind === 'ink' && (
          <svg className="inksvg" width={W} height={H}>
            <polyline points={drag.points.map((q) => `${(q[0] - page.x0) * zoom},${(q[1] - page.y0) * zoom}`).join(' ')} stroke={opts.color} strokeWidth={2 * zoom} fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        {editor && (
          <InlineEditor
            editor={editor}
            zoom={zoom}
            pos={[(editor.x - page.x0) * zoom, (editor.y - page.y0) * zoom]}
            color={opts.color}
            onCommit={commit}
            onChange={(v) => { editorValue.current = v; }}
            onCancel={() => { setEditor(null); setTextSel(null); }}
          />
        )}
      </div>
    </div>
  );
}
