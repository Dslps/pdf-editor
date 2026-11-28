// Кладёт исходный код программы в dist/source.tar.gz — его можно скачать со страницы «О программе».
// Нужно для AGPL-3.0 (лицензия MuPDF): пользователи, работающие с программой по сети, должны иметь
// возможность получить её исходный код. Запускается автоматически после «npm run build».
// Без зависимостей: tar пишется вручную, сжатие — встроенным zlib. Распаковка: tar -xzf source.tar.gz
// (tar есть в Windows 10/11, Linux, macOS) или 7-Zip.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INCLUDE = ['src', 'scripts', 'deploy', 'e2e', 'tests', 'public/fonts', 'public/about.html', 'index.html', 'package.json', 'package-lock.json',
  'vite.config.js', 'serve.js', 'LICENSE', 'start.bat', 'start-network.bat', 'README.md', 'DEPLOY.md', 'CHANGELOG.md', 'docs', '.gitignore', '.gitattributes'];
// не исходники: результаты тестов, сгенерированные копии из node_modules, большие модели OCR (Apache-2.0, ссылка в README)
const SKIP = [/(^|\/)out(-[\w-]+)?(\/|$)/, /^tests\/corpus\/out\//, /^public\/ocr\//, /^public\/tessdata\//, /\.saved$/];

function walk(rel, out) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return;
  const st = fs.statSync(abs);
  if (SKIP.some((r) => r.test(rel.replace(/\\/g, '/')))) return;
  if (st.isDirectory()) for (const n of fs.readdirSync(abs).sort()) walk(path.join(rel, n), out);
  else if (st.isFile()) out.push({ rel: rel.replace(/\\/g, '/'), abs, st });
}

function header(name, size, mtime) {
  const b = Buffer.alloc(512, 0);
  const put = (s, off, len) => b.write(s, off, Math.min(len, Buffer.byteLength(s)), 'utf8');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  let prefix = '';
  let nm = name;
  if (Buffer.byteLength(nm) > 100) { // формат ustar: длинный путь делится на prefix/name
    const k = nm.lastIndexOf('/', nm.length - 1);
    prefix = nm.slice(0, k); nm = nm.slice(k + 1);
    if (Buffer.byteLength(nm) > 100 || Buffer.byteLength(prefix) > 155) throw new Error('слишком длинный путь: ' + name);
  }
  put(nm, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  b.fill(' ', 148, 156);
  b.write('0', 156);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const x of b) sum += x;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return b;
}

const files = [];
for (const p of INCLUDE) walk(p, files);
const parts = [];
for (const f of files) {
  const data = fs.readFileSync(f.abs);
  parts.push(header('pdf-editor/' + f.rel, data.length, f.st.mtimeMs), data);
  if (data.length % 512) parts.push(Buffer.alloc(512 - (data.length % 512)));
}
parts.push(Buffer.alloc(1024));
const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const gz = zlib.gzipSync(Buffer.concat(parts), { level: 9 });
fs.writeFileSync(path.join(outDir, 'source.tar.gz'), gz);
console.log(`pack-source: ${files.length} файлов → dist/source.tar.gz (${(gz.length / 1048576).toFixed(1)} МБ)`);
