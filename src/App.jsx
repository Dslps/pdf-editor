import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPdfClient } from './core/client.js';
import Toolbar from './components/Toolbar.jsx';
import Thumbnails from './components/Thumbnails.jsx';
import PageView from './components/PageView.jsx';
import { downloadBytes, pickFile, readBytes } from './util.js';

const PAGE_GAP = 16;

export default function App() {
  const pdf = useMemo(() => createPdfClient(), []);
  const [info, setInfo] = useState(null); // { pages:[{w,h}], canUndo, canRedo }
  const [fileName, setFileName] = useState('document.pdf');
  const [version, setVersion] = useState(0); // растёт после каждого изменения -> перерисовка
  const [zoom, setZoom] = useState(1.25);
  const [tool, setTool] = useState('select');
  const [opts, setOpts] = useState({ color: '#d32f2f', hlColor: '#ffd400', fontSize: 12, erase: { text: true, images: true, paths: true } });
  const [selected, setSelected] = useState(null); // {page, kind:'object'|'annot', data}
  const [selPages, setSelPages] = useState(new Set());
  const [current, setCurrent] = useState(0);
  const [busy, setBusy] = useState(0);
  const [toast, setToast] = useState(null);
  const [search, setSearch] = useState({ query: '', hits: [], idx: 0 });
  const [matchCase, setMatchCase] = useState(false);
  const [dirty, setDirty] = useState(false);
  const scrollRef = useRef(null);
  const focusArea = useRef('pages');

  const notify = useCallback((text, kind = 'info') => {
    setToast({ text, kind, id: Date.now() });
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.kind === 'warn' ? 12000 : toast.kind === 'error' ? 6000 : 3500);
    return () => clearTimeout(t);
  }, [toast]);

  /** Вызов воркера. Изменяющие методы возвращают info -> обновляем состояние и перерисовываем. */
  const apply = useCallback(async (method, ...args) => {
    setBusy((b) => b + 1);
    try {
      const r = await pdf.call(method, ...args);
      if (r && r.pages) {
        setInfo({ pages: r.pages, canUndo: r.canUndo, canRedo: r.canRedo });
        setVersion((v) => v + 1);
        setSelected(null);
        if (method !== 'open') setDirty(true);
      }
      return r;
    } catch (e) {
      if (!/^(NEED|WRONG)_PASSWORD$/.test(e.message)) notify(e.message, 'error');
      throw e;
    } finally {
      setBusy((b) => b - 1);
    }
  }, [pdf, notify]);
  const query = useCallback((method, ...args) => pdf.call(method, ...args), [pdf]);

  // ---------- OCR (сканы) ----------
  const [ocrBusy, setOcrBusy] = useState(false);
  const runOcr = useCallback(async (force = false) => {
    if (!info || ocrBusy) return;
    const pages = selPages.size ? [...selPages].sort((a, b) => a - b) : [current];
    setOcrBusy(true);
    let done = 0, skipped = 0, words = 0;
    try {
      const { recognizePage } = await import('./core/ocr.js'); // движок OCR грузится только когда нужен
      for (const [k, i] of pages.entries()) {
        const label = `Распознаю стр. ${i + 1}${pages.length > 1 ? ` (${k + 1} из ${pages.length})` : ''}`;
        const r = await query('renderForOcr', i);
        if (r.hasText && !force) { skipped++; continue; }
        setToast({ text: `${label}…`, kind: 'info', id: 'ocr' });
        const payload = await recognizePage(r.png, r.scale, r.origin, (m) => {
          if (m.status === 'recognizing text') setToast({ text: `${label}: ${Math.round(m.progress * 100)}%`, kind: 'info', id: 'ocr' });
          else if (/loading|initializ/.test(m.status)) setToast({ text: `${label}: загрузка движка OCR…`, kind: 'info', id: 'ocr' });
        });
        const res = await apply('addOcr', i, payload);
        words += res.words; done++;
      }
      if (done) notify(`Распознано страниц: ${done}, слов: ${words}${skipped ? `; пропущено страниц с текстом: ${skipped}` : ''}. Текст можно искать, копировать и править.`);
      else notify('На выбранных страницах уже есть текст. Чтобы распознать всё равно — Shift+клик по «OCR».', 'warn');
    } catch (e) {
      notify('OCR: ' + (e?.message ?? e), 'error');
    } finally {
      setOcrBusy(false);
    }
  }, [info, ocrBusy, selPages, current, query, apply, notify]);

  // ---------- файл ----------
  const openBytes = useCallback(async (bytes, name) => {
    let password;
    for (;;) {
      try {
        const r = await apply('open', bytes, password);
        // предупреждения о свойствах документа — показываем сразу после открытия
        const warn = [];
        if (r.flags?.signed) warn.push('Документ подписан электронной подписью — после любых изменений подпись станет недействительной.');
        if (r.flags?.restricted) warn.push('Владелец документа запретил его изменение. Убедитесь, что у вас есть право его править.');
        if (warn.length) setTimeout(() => notify(warn.join(' '), 'warn'), 50);
        break;
      } catch (e) {
        if (e.message !== 'NEED_PASSWORD' && e.message !== 'WRONG_PASSWORD') return;
        password = prompt(e.message === 'WRONG_PASSWORD' ? 'Неверный пароль. Попробуйте ещё раз:' : `Файл «${name}» защищён паролем. Введите пароль:`);
        if (password == null) return;
      }
    }
    setFileName(name || 'document.pdf');
    setSelPages(new Set());
    setSearch({ query: '', hits: [], idx: 0 });
    setDirty(false);
    setCurrent(0);
    scrollRef.current?.scrollTo(0, 0);
  }, [apply]);

  const confirmDiscard = useCallback(
    () => !dirty || confirm('Есть несохранённые изменения. Открыть другой файл? Изменения будут потеряны.'),
    [dirty],
  );
  const openFile = useCallback(async (file) => {
    if (!file) return;
    await openBytes(await readBytes(file), file.name);
  }, [openBytes]);
  const openDialog = useCallback(async () => {
    if (!confirmDiscard()) return; // спрашиваем до выбора файла
    openFile(await pickFile('application/pdf,.pdf'));
  }, [confirmDiscard, openFile]);

  const saveFile = useCallback(async () => {
    const bytes = await query('save');
    downloadBytes(bytes, fileName);
    setDirty(false);
    notify('Файл сохранён');
  }, [query, fileName, notify]);

  // ---------- геометрия прокрутки ----------
  const offsets = useMemo(() => {
    if (!info) return [];
    let y = PAGE_GAP;
    return info.pages.map((p) => { const o = y; y += p.h * zoom + PAGE_GAP; return o; });
  }, [info, zoom]);

  const scrollToPage = useCallback((i, yInPage = 0) => {
    if (!offsets.length) return;
    scrollRef.current?.scrollTo({ top: offsets[Math.max(0, Math.min(i, offsets.length - 1))] + yInPage * zoom - 40 });
  }, [offsets, zoom]);

  const onScroll = useCallback(() => {
    const top = scrollRef.current.scrollTop + scrollRef.current.clientHeight / 3;
    let i = 0;
    while (i + 1 < offsets.length && offsets[i + 1] <= top) i++;
    setCurrent(i);
  }, [offsets]);

  const fitWidth = useCallback(() => {
    if (!info) return;
    const maxW = Math.max(...info.pages.map((p) => p.w));
    setZoom(Math.max(0.25, Math.min(4, (scrollRef.current.clientWidth - 48) / maxW)));
  }, [info]);

  // при смене зума держим текущую страницу на месте
  const prevZoom = useRef(zoom);
  useEffect(() => {
    if (prevZoom.current !== zoom) { prevZoom.current = zoom; scrollToPage(current); }
  }, [zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- поиск ----------
  const runSearch = useCallback(async (q) => {
    if (!q) { setSearch({ query: '', hits: [], idx: 0 }); return; }
    const hits = await apply('search', q, matchCase);
    setSearch({ query: q, hits, idx: 0 });
    if (hits.length) scrollToPage(hits[0].page, hits[0].rect[1]);
    else notify('Ничего не найдено');
  }, [apply, scrollToPage, notify, matchCase]);

  const stepSearch = useCallback((d) => {
    setSearch((s) => {
      if (!s.hits.length) return s;
      const idx = (s.idx + d + s.hits.length) % s.hits.length;
      scrollToPage(s.hits[idx].page, s.hits[idx].rect[1]);
      return { ...s, idx };
    });
  }, [scrollToPage]);

  const replaceAll = useCallback(async (from, to) => {
    if (!from) return;
    const r = await apply('replaceAll', from, to, matchCase);
    const over = r.report.filter((x) => x.overflow).length;
    const unsup = r.report.filter((x) => x.unsupported).length;
    const done = r.report.length - over - unsup;
    const problems = [over && `не влезло в строку: ${over}`, unsup && `неподдерживаемый шрифт: ${unsup}`].filter(Boolean).join(', ');
    notify(`Заменено: ${done}${problems ? `; ${problems}` : ''}`, problems ? 'error' : 'info');
    setSearch({ query: '', hits: [], idx: 0 });
  }, [apply, notify, matchCase]);

  // ---------- клавиатура ----------
  useEffect(() => {
    const onKey = async (e) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if (typing || !info) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); if (info.canUndo) apply('undo'); }
      else if (mod && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey))) { e.preventDefault(); if (info.canRedo) apply('redo'); }
      else if (mod && e.code === 'KeyS') { e.preventDefault(); saveFile(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selected) { e.preventDefault(); deleteSelected(); }
        // страницы — только клавишей Delete: Backspace слишком легко нажать случайно
        else if (e.key === 'Delete' && focusArea.current === 'thumbs' && selPages.size) { e.preventDefault(); deletePages([...selPages]); }
      } else if (e.key === 'Escape') { setSelected(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------- действия над страницами ----------
  const deletePages = useCallback(async (ix) => {
    if (!ix.length) return;
    if (ix.length >= info.pages.length) { notify('Нельзя удалить все страницы', 'error'); return; }
    await apply('deletePages', ix);
    setSelPages(new Set());
  }, [apply, info, notify]);

  const deleteSelected = useCallback(async () => {
    if (!selected) return;
    if (selected.kind === 'annot') await apply('deleteAnnotation', selected.page, selected.data.idx);
    else if (selected.data.type === 'text') await apply('deleteInRect', selected.page, selected.data.bbox, { text: true });
    else await apply('deleteObject', selected.page, selected.data);
  }, [selected, apply]);

  // ---------- drag&drop файла в окно ----------
  const onDrop = useCallback((e) => {
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type === 'application/pdf' || x.name.toLowerCase().endsWith('.pdf'));
    if (!f) return;
    e.preventDefault();
    if (confirmDiscard()) openFile(f);
  }, [openFile, confirmDiscard]);

  useEffect(() => {
    const warn = (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // для автотестов и отладки: актуальная версия документа и масштаб
  useEffect(() => { document.body.dataset.version = String(version); document.body.dataset.zoom = String(zoom); }, [version, zoom]);

  const ctx = { pdf, apply, query, notify, zoom, tool, opts, version, selected, setSelected, search, setTool };

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <Toolbar
        hasDoc={!!info}
        info={info}
        fileName={fileName}
        dirty={dirty}
        tool={tool}
        setTool={(t) => { setTool(t); setSelected(null); }}
        opts={opts}
        setOpts={setOpts}
        zoom={zoom}
        setZoom={setZoom}
        fitWidth={fitWidth}
        current={current}
        goTo={scrollToPage}
        onOpen={openDialog}
        onSave={saveFile}
        onUndo={() => apply('undo')}
        onRedo={() => apply('redo')}
        onOcr={runOcr}
        ocrBusy={ocrBusy}
        search={search}
        runSearch={runSearch}
        stepSearch={stepSearch}
        replaceAll={replaceAll}
        matchCase={matchCase}
        setMatchCase={(v) => { setMatchCase(v); setSearch({ query: '', hits: [], idx: 0 }); }}
        selected={selected}
        onDeleteSelected={deleteSelected}
        onFlatten={async () => {
          if (confirm('Впечатать аннотации и поля форм в страницы? Редактировать их потом будет нельзя.')) await apply('flatten');
        }}
      />
      <div className="body">
        {info && (
          <Thumbnails
            pdf={pdf}
            apply={apply}
            query={query}
            info={info}
            version={version}
            current={current}
            selPages={selPages}
            setSelPages={setSelPages}
            goTo={scrollToPage}
            deletePages={deletePages}
            onFocus={() => (focusArea.current = 'thumbs')}
            fileName={fileName}
            notify={notify}
          />
        )}
        <main className="viewer" ref={scrollRef} onScroll={onScroll} onPointerDown={() => (focusArea.current = 'pages')}>
          {!info && (
            <div className="empty">
              <p>Перетащите PDF сюда или</p>
              <button className="primary" onClick={openDialog}>Открыть файл</button>
              <p className="muted">Всё работает локально, файл никуда не отправляется.</p>
            </div>
          )}
          {info && info.pages.map((p, i) => (
            <PageView key={i} index={i} page={p} top={offsets[i]} ctx={ctx} />
          ))}
          {info && (
            <div style={{
              height: (offsets.at(-1) ?? 0) + (info.pages.at(-1)?.h ?? 0) * zoom + PAGE_GAP,
              width: Math.max(...info.pages.map((p) => p.w)) * zoom + 32, // даёт горизонтальную прокрутку широким страницам
            }} />
          )}
        </main>
      </div>
      {busy > 0 && <div className="busy" title="Выполняется…" />}
      {toast && <div key={toast.id} className={`toast ${toast.kind}`} onClick={() => setToast(null)} title="Закрыть">{toast.text}</div>}
    </div>
  );
}
