import React, { useEffect, useRef, useState } from 'react';

const TITLES = {
  replace: 'Заменить текст',
  addText: 'Новый текст',
  freetext: 'Надпись',
  note: 'Заметка',
  widget: 'Значение поля',
};

/** Всплывающее поле ввода поверх страницы. Enter — применить, Shift+Enter — новая строка, Esc — отмена. */
export default function InlineEditor({ editor, zoom, pos, color, onCommit, onCancel, onChange }) {
  const [value, setValue] = useState(editor.value);
  const ref = useRef(null);
  const multiline = editor.mode !== 'replace' && editor.mode !== 'widget';

  useEffect(() => {
    // фокус сразу, чтобы не потерять первые нажатия; и повторно на следующем кадре,
    // если браузер всё же увёл фокус
    const focus = () => { if (document.activeElement !== ref.current) { ref.current?.focus(); ref.current?.select?.(); } };
    focus();
    const t = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(t);
  }, []);

  const fontPx = Math.max(12, Math.min(40, (editor.size ?? 12) * zoom));
  const minW = editor.rect ? (editor.rect[2] - editor.rect[0]) * zoom + 40 : 220;

  return (
    <div
      className="inline-editor"
      style={{ left: pos[0], top: pos[1] - 4 }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
    >
      <div className="ie-title">{TITLES[editor.mode]}{editor.mode === 'replace' && <span className="muted"> (было: «{editor.orig}»)</span>}</div>
      {editor.mode === 'widget' && editor.widget?.options?.length ? (
        <select
          ref={ref}
          value={value}
          size={editor.widget.type === 'listbox' ? Math.min(6, editor.widget.options.length) : undefined}
          onChange={(e) => { setValue(e.target.value); onChange?.(e.target.value); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); onCommit(value); }
            if (e.key === 'Escape') onCancel();
          }}
        >
          {!editor.widget.options.includes(value) && <option value={value}>{value || '—'}</option>}
          {editor.widget.options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      ) : editor.mode === 'widget' && editor.widget?.multiline ? (
        <textarea
          ref={ref}
          value={value}
          rows={Math.max(3, value.split('\n').length)}
          style={{ fontSize: fontPx, minWidth: minW }}
          onChange={(e) => { setValue(e.target.value); onChange?.(e.target.value); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onCommit(value); }
            if (e.key === 'Escape') onCancel();
          }}
        />
      ) : multiline ? (
        <textarea
          ref={ref}
          value={value}
          rows={Math.max(2, value.split('\n').length)}
          style={{ fontSize: fontPx, minWidth: minW, color: editor.mode === 'addText' || editor.mode === 'freetext' ? color : undefined }}
          onChange={(e) => { setValue(e.target.value); onChange?.(e.target.value); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onCommit(value); }
            if (e.key === 'Escape') onCancel();
          }}
        />
      ) : (
        <input
          ref={ref}
          value={value}
          style={{ fontSize: fontPx, width: Math.max(minW, value.length * fontPx * 0.6 + 30), fontFamily: editor.mode === 'replace' ? 'Times New Roman, Liberation Serif, serif' : undefined }}
          onChange={(e) => { setValue(e.target.value); onChange?.(e.target.value); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); onCommit(value); }
            if (e.key === 'Escape') onCancel();
          }}
        />
      )}
      <div className="ie-btns">
        <button className="primary" onClick={() => onCommit(value)}>Применить</button>
        <button onClick={onCancel}>Отмена</button>
        {editor.mode === 'replace' && <button className="danger" onClick={() => onCommit('')} title="Удалить этот текст">Удалить</button>}
      </div>
    </div>
  );
}
