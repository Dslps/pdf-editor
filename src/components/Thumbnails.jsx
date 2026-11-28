import React, { useEffect, useRef, useState } from 'react';
import { downloadBytes, pickFile, readBytes } from '../util.js';

const THUMB_W = 120;

function Thumb({ pdf, index, page, version, selected, current, onClick, onDoubleClick, dragProps, dropSide }) {
  const canvasRef = useRef(null);
  const boxRef = useRef(null);
  const [visible, setVisible] = useState(false);
  const scale = THUMB_W / page.w;

  useEffect(() => {
    const io = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting), { rootMargin: '300px' });
    io.observe(boxRef.current);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    pdf.call('render', index, scale * (window.devicePixelRatio || 1)).then(({ width, height, data }) => {
      if (!alive || !canvasRef.current) return;
      const c = canvasRef.current;
      c.width = width; c.height = height;
      c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
    }).catch(() => {});
    return () => { alive = false; };
  }, [visible, version, index, scale, pdf]);

  return (
    <div
      ref={boxRef}
      className={`thumb ${selected ? 'selected' : ''} ${current ? 'current' : ''} ${dropSide ? 'drop-' + dropSide : ''}`}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      draggable
      {...dragProps}
      data-page={index}
    >
      <canvas ref={canvasRef} style={{ width: THUMB_W, height: page.h * scale }} />
      <span className="num">{index + 1}</span>
    </div>
  );
}

export default function Thumbnails({ pdf, apply, query, info, version, current, selPages, setSelPages, goTo, deletePages, onFocus, fileName, notify }) {
  const [drag, setDrag] = useState(null); // { from: [indices], over: index, side: 'before'|'after' }
  const lastClick = useRef(null);
  const n = info.pages.length;

  const targets = () => (selPages.size ? [...selPages].sort((a, b) => a - b) : [current]);

  const click = (i, e) => {
    onFocus();
    const s = new Set(e.ctrlKey || e.metaKey ? selPages : []);
    if (e.shiftKey && lastClick.current !== null) {
      const [a, b] = [Math.min(lastClick.current, i), Math.max(lastClick.current, i)];
      for (let k = a; k <= b; k++) s.add(k);
    } else if ((e.ctrlKey || e.metaKey) && s.has(i)) s.delete(i);
    else s.add(i);
    lastClick.current = i;
    setSelPages(s);
    goTo(i);
  };

  const drop = async () => {
    if (!drag || drag.over == null) return setDrag(null);
    const moving = drag.from;
    let at = drag.over + (drag.side === 'after' ? 1 : 0);
    const rest = [...Array(n).keys()].filter((k) => !moving.includes(k));
    at -= moving.filter((k) => k < at).length;
    const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    setDrag(null);
    if (order.every((v, k) => v === k)) return;
    await apply('reorder', order);
    setSelPages(new Set(moving.map((_, k) => at + k)));
  };

  const act = {
    rotL: () => apply('rotate', targets(), -90),
    rotR: () => apply('rotate', targets(), 90),
    del: () => deletePages(targets()),
    dup: async () => { const t = targets(); for (const i of [...t].reverse()) await apply('duplicate', i); },
    blank: () => {
      const i = targets().at(-1);
      return apply('insertBlank', i + 1, info.pages[i].w, info.pages[i].h);
    },
    insertPdf: async () => {
      const f = await pickFile('application/pdf,.pdf');
      if (!f) return;
      await apply('insertPdf', await readBytes(f), targets().at(-1) + 1);
      notify(`Вставлены страницы из «${f.name}»`);
    },
    extract: async () => {
      const t = targets();
      const bytes = await query('extract', t);
      downloadBytes(bytes, fileName.replace(/\.pdf$/i, '') + `_стр_${t.map((x) => x + 1).join('-').slice(0, 40)}.pdf`);
    },
  };

  const listRef = useRef(null);
  useEffect(() => {
    const el = listRef.current?.querySelector(`.thumb[data-page="${current}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const label = selPages.size > 1 ? `Выбрано: ${selPages.size}` : `Стр. ${targets()[0] + 1}`;

  return (
    <aside className="sidebar" onPointerDown={onFocus}>
      <div className="side-actions">
        <div className="muted small">{label}</div>
        <div className="btns">
          <button onClick={act.rotL} title="Повернуть влево">⟲</button>
          <button onClick={act.rotR} title="Повернуть вправо">⟳</button>
          <button onClick={act.dup} title="Дублировать">⧉</button>
          <button onClick={act.del} title="Удалить (Delete)" className="danger">🗑</button>
        </div>
        <div className="btns">
          <button onClick={act.blank} title="Пустая страница после выбранной">+ пустая</button>
          <button onClick={act.insertPdf} title="Вставить страницы из другого PDF после выбранной">+ PDF</button>
        </div>
        <div className="btns">
          <button onClick={act.extract} title="Сохранить выбранные страницы отдельным файлом">⇩ Извлечь</button>
          {selPages.size > 0 && <button onClick={() => setSelPages(new Set())}>Снять</button>}
        </div>
      </div>
      <div className="thumbs" ref={listRef} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); drop(); }}>
        {info.pages.map((p, i) => (
          <Thumb
            key={i}
            pdf={pdf}
            index={i}
            page={p}
            version={version}
            selected={selPages.has(i)}
            current={i === current}
            onClick={(e) => click(i, e)}
            onDoubleClick={() => goTo(i)}
            dropSide={drag && drag.over === i ? drag.side : null}
            dragProps={{
              onDragStart: (e) => {
                const from = selPages.has(i) ? [...selPages].sort((a, b) => a - b) : [i];
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', 'pages');
                setDrag({ from, over: null });
              },
              onDragOver: (e) => {
                if (!drag) return;
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                const side = e.clientY < r.top + r.height / 2 ? 'before' : 'after';
                if (drag.over !== i || drag.side !== side) setDrag({ ...drag, over: i, side });
              },
              onDragEnd: () => setDrag(null),
            }}
          />
        ))}
      </div>
    </aside>
  );
}
