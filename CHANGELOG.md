# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [SemVer](https://semver.org/).

## [1.0.0] - 2026-11-28

First release.

### Added
- PDF editor in the browser on MuPDF (WebAssembly) and React; works fully offline, documents stay on the user's computer.
- Text editing in place with the document's own fonts (Type0/Identity-H, TrueType, Type1, Type3) and style-matched fallback fonts.
- Line layout: justified paragraphs reflow, hyphenated words are joined and re-hyphenated by syllables, table cells and tab stops keep positions, condensed text (Tz/Tc) is preserved.
- Editing rotated text at any angle, on rotated pages too.
- New text is inserted at the original place in the content stream (reading order and copy-paste stay correct).
- Moving and deleting images, vector paths (exactly one path) and text lines or whole paragraphs.
- Pages: reorder, rotate, duplicate, delete, insert blank pages or pages from another PDF, extract pages.
- Annotations (highlight, shapes, ink, free text, notes), form filling, flattening.
- OCR of scanned pages (Russian, Turkmen, English) with an invisible text layer; editing scans by painting over with the paper colour and shifting the rest of the line with its pixels.
- Search and replace (case-insensitive, Cyrillic included), undo/redo, password-protected, signed and restricted documents.
- Static server for a local network (`serve.js`: `--host`, `--port`, `--log`, ETag/304 caching), Windows auto-start scripts, systemd unit.
- About page with licenses and the source archive (`dist/source.tar.gz`) as AGPL requires.
- Deployment guide (`DEPLOY.md`) and a user guide in Russian (`docs/ru`).
