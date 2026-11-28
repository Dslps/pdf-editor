import React, { useEffect, useState } from 'react';

export const TOOLS = [
  { id: 'select', icon: '⬚', label: 'Выбор', hint: 'Клик по картинке, фигуре, строке текста или аннотации; Shift+клик по тексту — весь абзац. Перетаскивание двигает выбранное, Delete удаляет.' },
  { id: 'text', icon: 'Т̲', label: 'Правка текста', hint: 'Клик по слову или выделение протяжкой в пределах строки, затем введите новый текст и нажмите Enter.' },
  { id: 'addText', icon: 'T+', label: 'Добавить текст', hint: 'Клик в место, где начнётся текст. Enter вставляет, Shift+Enter переносит строку.' },
  { id: 'image', icon: '▣+', label: 'Картинка', hint: 'Клик в место вставки, затем выберите файл PNG или JPEG.' },
  { id: 'erase', icon: '⌫', label: 'Ластик', hint: 'Обведите область: выбранные типы объектов внутри неё будут удалены из страницы.' },
  { sep: true },
  { id: 'highlight', icon: '▌', label: 'Маркер', hint: 'Выделите текст протяжкой.' },
  { id: 'rect', icon: '□', label: 'Прямоугольник', hint: 'Протяните рамку.' },
  { id: 'ellipse', icon: '○', label: 'Овал', hint: 'Протяните рамку.' },
  { id: 'ink', icon: '✎', label: 'Карандаш', hint: 'Рисуйте с зажатой кнопкой мыши.' },
  { id: 'freetext', icon: 'A▭', label: 'Надпись', hint: 'Клик или рамка, затем введите текст.' },
  { id: 'note', icon: '🗨', label: 'Заметка', hint: 'Клик, затем введите текст заметки.' },
  { id: 'form', icon: '☑', label: 'Формы', hint: 'Клик по полю формы, чтобы заполнить.' },
];

export default function Toolbar(p) {
  const [q, setQ] = useState('');
  const [rep, setRep] = useState('');
  const [showReplace, setShowReplace] = useState(false);
  const toolInfo = TOOLS.find((t) => t.id === p.tool);
  const n = p.info?.pages.length ?? 0;
  const [pageInput, setPageInput] = useState('1');
  useEffect(() => setPageInput(String(p.current + 1)), [p.current]);

  const usesColor = ['highlight', 'rect', 'ellipse', 'ink', 'freetext', 'addText', 'note'].includes(p.tool);
  const usesSize = ['addText', 'freetext'].includes(p.tool);

  return (
    <header className="toolbar">
      <div className="row">
        <div className="group">
          <button onClick={p.onOpen} title="Открыть PDF (или перетащите файл в окно)">📂 Открыть</button>
          <button onClick={p.onSave} disabled={!p.hasDoc} title="Сохранить (Ctrl+S)" className={p.dirty ? 'primary' : ''}>💾 Сохранить</button>
          <button onClick={p.onUndo} disabled={!p.info?.canUndo} title="Отменить (Ctrl+Z)">↶</button>
          <button onClick={p.onRedo} disabled={!p.info?.canRedo} title="Повторить (Ctrl+Y)">↷</button>
          <button
            onClick={(e) => p.onOcr(e.shiftKey)}
            disabled={!p.hasDoc || p.ocrBusy}
            data-action="ocr"
            title="Распознать текст на скане (русский, туркменский, английский): текущая страница или выделенные миниатюры. Shift+клик — и на страницах, где текст уже есть. Работает без сети."
          >{p.ocrBusy ? '⏳ OCR…' : '🔍 OCR'}</button>
        </div>

        <div className="group tools">
          {TOOLS.map((t, k) => t.sep ? <span key={k} className="sep" /> : (
            <button
              key={t.id}
              className={`tool ${p.tool === t.id ? 'active' : ''}`}
              onClick={() => p.setTool(t.id)}
              disabled={!p.hasDoc}
              title={`${t.label}: ${t.hint}`}
              data-tool={t.id}
            >
              <span className="ico">{t.icon}</span>
              <span className="lbl">{t.label}</span>
            </button>
          ))}
        </div>

        <div className="group">
          <button onClick={() => p.setZoom((z) => Math.max(0.25, +(z / 1.2).toFixed(2)))} disabled={!p.hasDoc} title="Уменьшить">−</button>
          <span className="zoom">{Math.round(p.zoom * 100)}%</span>
          <button onClick={() => p.setZoom((z) => Math.min(5, +(z * 1.2).toFixed(2)))} disabled={!p.hasDoc} title="Увеличить">+</button>
          <button onClick={p.fitWidth} disabled={!p.hasDoc} title="По ширине">↔</button>
        </div>
      </div>

      <div className="row second">
        <div className="group">
          <span className="file" title={p.fileName}>{p.fileName}{p.dirty ? ' •' : ''}</span>
          {p.hasDoc && (
            <span className="pager">
              стр.
              <input
                value={pageInput}
                inputMode="numeric"
                onFocus={(e) => e.target.select()} // клик и сразу набор номера — без дописывания к старому
                onMouseUp={(e) => e.preventDefault()}
                onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
                onKeyDown={(e) => { if (e.key === 'Enter') p.goTo(Math.max(1, Math.min(n, +pageInput || 1)) - 1); }}
                aria-label="Номер страницы"
              />
              из {n}
            </span>
          )}
        </div>

        <div className="group options">
          {toolInfo && <span className="hint">{toolInfo.hint}</span>}
          {usesColor && (
            <label title="Цвет">
              <input
                type="color"
                value={p.tool === 'highlight' ? p.opts.hlColor : p.opts.color}
                onChange={(e) => p.setOpts({ ...p.opts, [p.tool === 'highlight' ? 'hlColor' : 'color']: e.target.value })}
              />
            </label>
          )}
          {usesSize && (
            <label>
              кегль
              <input type="number" min="4" max="96" value={p.opts.fontSize} style={{ width: 52 }}
                onChange={(e) => p.setOpts({ ...p.opts, fontSize: +e.target.value || 12 })} />
            </label>
          )}
          {p.tool === 'erase' && ['text', 'images', 'paths'].map((k) => (
            <label key={k}>
              <input type="checkbox" checked={p.opts.erase[k]}
                onChange={(e) => p.setOpts({ ...p.opts, erase: { ...p.opts.erase, [k]: e.target.checked } })} />
              {{ text: 'текст', images: 'картинки', paths: 'графика' }[k]}
            </label>
          ))}
          {p.selected && (
            <button className="danger" onClick={p.onDeleteSelected} title="Удалить выбранное (Delete)">🗑 Удалить выбранное</button>
          )}
          {p.tool === 'form' && <button onClick={p.onFlatten}>Впечатать поля и аннотации</button>}
        </div>

        <div className="group search">
          <input
            placeholder="Поиск…"
            value={q}
            disabled={!p.hasDoc}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (q === p.search.query && p.search.hits.length ? p.stepSearch(e.shiftKey ? -1 : 1) : p.runSearch(q));
              if (e.key === 'Escape') { setQ(''); p.runSearch(''); }
            }}
          />
          {p.search.hits.length > 0 && (
            <>
              <span className="muted search-count">{p.search.idx + 1}/{p.search.hits.length}</span>
              <button onClick={() => p.stepSearch(-1)}>↑</button>
              <button onClick={() => p.stepSearch(1)}>↓</button>
            </>
          )}
          <button
            className={p.matchCase ? 'active-toggle' : ''}
            onClick={() => p.setMatchCase(!p.matchCase)}
            disabled={!p.hasDoc}
            title={p.matchCase ? 'Учитывать регистр: включено' : 'Учитывать регистр: выключено'}
            aria-pressed={p.matchCase}
          >Aa</button>
          <button onClick={() => setShowReplace((s) => !s)} disabled={!p.hasDoc} title="Заменить во всём документе">⇄</button>
          {showReplace && (
            <>
              <input placeholder="Заменить на…" value={rep} onChange={(e) => setRep(e.target.value)} />
              <button onClick={() => p.replaceAll(q, rep)} disabled={!q}>Заменить все</button>
            </>
          )}
          <a className="about-link" href="about.html" target="_blank" rel="noopener" title="О программе, лицензии и исходный код">ⓘ</a>
        </div>
      </div>
    </header>
  );
}
