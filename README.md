# pdf-editor

A PDF editor that runs in the browser and works fully offline: edit text in place, move and delete objects, manage pages,
annotations and forms, and recognize scanned pages (OCR: Russian, Turkmen, English). Built on MuPDF (WebAssembly), React and Tesseract.

Documents never leave the user's computer: the server only serves the application files.

Documentation in Russian: [docs/ru](docs/ru/README.md) · deployment guide: [DEPLOY.md](DEPLOY.md) ([RU](docs/ru/DEPLOY.md)) · guide for end users (RU): [docs/ru/ПОЛЬЗОВАТЕЛЯМ.md](docs/ru/ПОЛЬЗОВАТЕЛЯМ.md).

## Quick start

Node.js 18+ is required.

```
git clone https://github.com/Dslps/pdf-editor.git
cd pdf-editor
npm install          # once, needs internet; copies the OCR engine into public/ocr
npm run build        # builds the app into dist/
node serve.js        # http://localhost:8765/
```

For a local network: `node serve.js --host 0.0.0.0` (or `start-network.bat`). To start it together with Windows,
run `deploy\windows\install-service.bat` as administrator; for Linux there is a systemd unit in `deploy/linux`.
Step by step: [DEPLOY.md](DEPLOY.md).

After `npm run build` the `dist/` folder is the whole application. Copy it with `serve.js` to any machine with Node.js
and it runs without internet.

## Features

- **Text editing in place.** Click a word, type, press Enter. The document's own embedded font is reused (Type0/Identity-H,
  TrueType, Type1, Type3); missing glyphs fall back to a matching Liberation font (serif/sans, bold/italic).
  Lines are re-laid out: justified paragraphs reflow across lines, hyphenated words are joined and re-hyphenated
  by syllables (Russian, Turkmen, Latin), table cells and tab stops keep their positions, condensed text (Tz/Tc) is preserved.
  Rotated text is edited in its own frame. New text is written at the same place in the content stream, so reading
  order and copy-paste stay correct.
- **Objects.** Select images, vector graphics, text lines (Shift+click selects the whole paragraph) and annotations;
  drag to move, Delete to remove. A vector path is moved or deleted exactly, without touching neighbours.
- **Pages.** Thumbnails, reorder by drag and drop, rotate, duplicate, delete, insert blank pages or pages from another PDF,
  extract selected pages.
- **Annotations and forms.** Highlight, rectangle, ellipse, ink, free text, sticky notes; fill text fields, checkboxes,
  radio buttons, combo/list boxes; flatten.
- **OCR.** Recognizes scanned pages offline (Tesseract models `rus` + `Latin`; the Latin script model covers all Turkmen
  letters ä ç ň ö ş ü ý ž and English). An invisible text layer makes scans searchable and editable: an edited word
  is painted over with the paper colour and the new text is written in the ink colour; the rest of the line is shifted
  together with the scan pixels.
- **Other.** Case-insensitive search (Cyrillic included), replace all, undo/redo for every operation, password-protected
  files, warnings for signed and restricted documents, large documents (tested with 1000 pages and A0 sheets).

## Tests

```
npm test                 # core checks without a browser (~3–4 min, OCR included)
node serve.js            # then, in another terminal, browser checks (Chrome or Edge; CHROME=path to override):
npm run test:e2e
BOOK=book.pdf npm run test:book   # main scenario on a large document of your own (100+ pages, not included)
APP_URL=http://<address>:8765/ node e2e/lan-check.mjs   # the server over a LAN address (plain http)
```

Without `BOOK`, the memory check (`e2e/memtest.mjs`) is skipped and one check in `tests/logic-tests.mjs` does not run.
Test PDFs are in `tests/corpus/`.

## Project layout

- `src/core/pdfops.js` — all PDF operations (MuPDF.js); runs in the browser worker and in Node.
- `src/core/content.js` — parsing and precise editing of page content streams.
- `src/core/ocr.js`, `src/core/ocr-map.js` — OCR in the browser (tesseract.js) and the text layer.
- `src/core/pdf.worker.js`, `src/core/client.js` — the Web Worker and its RPC client.
- `src/App.jsx`, `src/components/` — the React UI.
- `serve.js` — dependency-free static server (`--host`, `--port`, `--log`, ETag/304 caching).
- `scripts/` — copying the OCR engine on install; packing `dist/source.tar.gz` after build.
- `deploy/` — Windows auto-start scripts and a systemd unit.
- `public/tessdata/` — OCR models (`rus`, `Latin` from tessdata_fast, ~93 MB; kept in the repository so the build works offline).

## License

GNU AGPL-3.0-or-later (see [LICENSE](LICENSE)), because MuPDF is AGPL. When people use the editor over a network,
AGPL requires offering them the source code: this is built in — the ⓘ button opens the About page with a link to
`source.tar.gz`, which is regenerated on every build.

Third-party components: MuPDF / mupdf.js — AGPL-3.0; React — MIT; tesseract.js, Tesseract core and the tessdata models —
Apache-2.0; Liberation fonts — SIL OFL 1.1 (`PdfEdOcr.ttf` is Liberation Sans under another name, as OFL requires for a
modified version); DejaVu fonts — free license. License texts are in `public/fonts/`, `public/ocr/`, `public/tessdata/`.
