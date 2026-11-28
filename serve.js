// Статический сервер PDF-редактора без зависимостей (только Node.js 18+).
//
//   node serve.js                          только этот компьютер: http://localhost:8765/
//   node serve.js --host 0.0.0.0           доступ из локальной сети
//   node serve.js --host 0.0.0.0 --port 80 --log
//
// То же через переменные окружения: HOST, PORT, LOG=1.
// Сервер только отдаёт файлы приложения из папки dist/. PDF-файлы пользователей на сервер
// не загружаются: всё открывается, правится и сохраняется в браузере пользователя.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const args = process.argv.slice(2);
const arg = (name) => { const k = args.indexOf(`--${name}`); return k >= 0 ? (args[k + 1] && !args[k + 1].startsWith('--') ? args[k + 1] : true) : undefined; };
if (arg('help')) {
  console.log('node serve.js [--host 127.0.0.1|0.0.0.0] [--port 8765] [--log]');
  process.exit(0);
}
const HOST = String(arg('host') ?? process.env.HOST ?? '127.0.0.1');
const PORT = Number(arg('port') ?? process.env.PORT ?? 8765);
const LOG = Boolean(arg('log') ?? (process.env.LOG && process.env.LOG !== '0'));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm',
  '.pdf': 'application/pdf', '.ttf': 'font/ttf', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.gz': 'application/gzip',
  '.traineddata': 'application/octet-stream',
};

if (!fs.existsSync(path.join(ROOT, 'index.html'))) {
  console.error(`Нет собранного приложения: ${path.join(ROOT, 'index.html')}. Выполните «npm run build» или распакуйте архив целиком.`);
  process.exit(1);
}

const log = (req, status) => { if (LOG) console.log(`${new Date().toISOString()} ${req.socket.remoteAddress} ${req.method} ${req.url} ${status}`); };

const server = http.createServer((req, res) => {
  const send = (status, body = '', headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers }); res.end(body); log(req, status); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(400, 'Bad Request');
  }
  if (rel.includes('\0')) return send(400, 'Bad Request');
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  // защита от выхода за пределы dist/ (../, абсолютные пути, похожие имена папок)
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return send(403, 'Forbidden');

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(404, 'Not Found');
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Last-Modified': st.mtime.toUTCString(),
      ETag: etag,
      // файлы в assets/ имеют хеш в имени — их можно кэшировать навсегда; остальное (index.html,
      // модели OCR, шрифты) браузер перепроверяет и при отсутствии изменений получает 304 без загрузки
      'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
      res.end();
      return log(req, 304);
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return log(req, 200); }
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    log(req, 200);
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Порт ${PORT} уже занят (возможно, редактор уже запущен). Укажите другой: --port 8766`);
  else if (e.code === 'EACCES') console.error(`Нет прав открыть порт ${PORT}. Порты ниже 1024 требуют прав администратора — выберите, например, 8765.`);
  else if (e.code === 'EADDRNOTAVAIL') console.error(`Адрес ${HOST} не принадлежит этому компьютеру. Для доступа из сети используйте --host 0.0.0.0`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('PDF-редактор запущен. Не закрывайте это окно, пока редактор нужен.');
  if (HOST === '0.0.0.0' || HOST === '::') {
    console.log(`  на этом компьютере:  http://localhost:${PORT}/`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) console.log(`  из локальной сети:   http://${a.address}:${PORT}/`);
    }
  } else {
    console.log(`  http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}/`);
    if (HOST === '127.0.0.1') console.log('  (доступ только с этого компьютера; для сети: --host 0.0.0.0)');
  }
});

// корректное завершение (служба, Ctrl+C)
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
