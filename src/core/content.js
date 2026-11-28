// Разбор потока содержимого PDF: токены → операторы → интерпретация с отслеживанием CTM,
// состояния текста и путей. Нужен, чтобы точечно править поток: сдвигать/удалять один путь,
// вставлять новый текст в то же место потока, где был старый (порядок чтения).
//
// Поток читается как строка latin1 (1 символ = 1 байт), позиции — индексы в этой строке.

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));

/** Байты → строка latin1 и обратно. */
export const bytesToLatin1 = (u8) => { let s = ''; for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000)); return s; };
export const latin1ToBytes = (s) => { const u = new Uint8Array(s.length); for (let k = 0; k < s.length; k++) u[k] = s.charCodeAt(k) & 0xff; return u; };

/**
 * Разбить поток на операторы: [{op, args, s, e}] — s/e: начало первого операнда и конец оператора.
 * Строки возвращаются как {str: [байты]}, имена как {name}, массивы как JS-массивы, словари как {dict}.
 */
export function parseOps(src) {
  const n = src.length;
  let p = 0;
  const ops = [];
  let args = [], argStart = -1;
  const code = (k) => src.charCodeAt(k);
  const skipWs = () => {
    for (;;) {
      while (p < n && WS.has(code(p))) p++;
      if (p < n && src[p] === '%') { while (p < n && src[p] !== '\n' && src[p] !== '\r') p++; continue; }
      return;
    }
  };
  const readValue = () => {
    skipWs();
    const c = src[p];
    if (c === '(') {
      p++;
      let depth = 1; const out = [];
      while (p < n) {
        const ch = src[p++];
        if (ch === '\\') {
          const e = src[p++];
          const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
          if (e in map) out.push(map[e]);
          else if (e >= '0' && e <= '7') {
            let o = e;
            for (let k = 0; k < 2 && src[p] >= '0' && src[p] <= '7'; k++) o += src[p++];
            out.push(parseInt(o, 8) & 0xff);
          } else if (e === '\r') { if (src[p] === '\n') p++; } else if (e === '\n') { /* перенос строки */ } else out.push(e.charCodeAt(0));
          continue;
        }
        if (ch === '(') depth++;
        if (ch === ')' && --depth === 0) break;
        out.push(ch.charCodeAt(0));
      }
      return { str: out };
    }
    if (c === '<' && src[p + 1] === '<') {
      p += 2;
      const dict = {};
      for (;;) {
        skipWs();
        if (p >= n) break;
        if (src[p] === '>' && src[p + 1] === '>') { p += 2; break; }
        const k = readValue();
        const v = readValue();
        if (k && k.name !== undefined) dict[k.name] = v;
      }
      return { dict };
    }
    if (c === '<') {
      p++;
      let hex = '';
      while (p < n && src[p] !== '>') { if (/[0-9a-fA-F]/.test(src[p])) hex += src[p]; p++; }
      p++;
      if (hex.length % 2) hex += '0';
      const out = [];
      for (let k = 0; k < hex.length; k += 2) out.push(parseInt(hex.slice(k, k + 2), 16));
      return { str: out, hex: true };
    }
    if (c === '[') {
      p++;
      const arr = [];
      for (;;) {
        skipWs();
        if (p >= n) break;
        if (src[p] === ']') { p++; break; }
        arr.push(readValue());
      }
      return arr;
    }
    if (c === '/') {
      p++;
      let s = '';
      while (p < n && !WS.has(code(p)) && !DELIM.has(code(p))) s += src[p++];
      return { name: s.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    // число или ключевое слово
    let s = '';
    while (p < n && !WS.has(code(p)) && !DELIM.has(code(p))) s += src[p++];
    if (s === '' && p < n) { p++; return { kw: src[p - 1] }; } // одиночный разделитель вроде ']' — пропускаем
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return +s;
    return { kw: s };
  };
  while (p < n) {
    skipWs();
    if (p >= n) break;
    const start = p;
    const v = readValue();
    if (v && v.kw !== undefined) {
      if (v.kw === 'true' || v.kw === 'false' || v.kw === 'null') { if (argStart < 0) argStart = start; args.push(v.kw === 'true' ? true : v.kw === 'false' ? false : null); continue; }
      if (v.kw === 'BI') {
        // встроенная картинка: BI <словарь> ID <байты> EI — пропускаем целиком
        const id = src.indexOf('ID', p);
        let q = id + 3;
        for (;;) {
          q = src.indexOf('EI', q);
          if (q < 0) { q = n; break; }
          if (WS.has(code(q - 1)) && (q + 2 >= n || WS.has(code(q + 2)) || DELIM.has(code(q + 2)))) break;
          q += 2;
        }
        p = Math.min(n, q + 2);
        ops.push({ op: 'BI', args: [], s: argStart >= 0 ? argStart : start, e: p });
        args = []; argStart = -1;
        continue;
      }
      ops.push({ op: v.kw, args, s: argStart >= 0 ? argStart : start, e: p });
      args = []; argStart = -1;
    } else {
      if (argStart < 0) argStart = start;
      args.push(v);
    }
  }
  return ops;
}

// ---------- матрицы (как в MuPDF: [a b c d e f], строка-вектор) ----------
export const IDENTITY = [1, 0, 0, 1, 0, 0];
export const concat = (A, B) => [
  A[0] * B[0] + A[1] * B[2], A[0] * B[1] + A[1] * B[3],
  A[2] * B[0] + A[3] * B[2], A[2] * B[1] + A[3] * B[3],
  A[4] * B[0] + A[5] * B[2] + B[4], A[4] * B[1] + A[5] * B[3] + B[5],
];
export const invert = (M) => {
  const det = M[0] * M[3] - M[1] * M[2];
  if (Math.abs(det) < 1e-12) return null;
  const a = M[3] / det, b = -M[1] / det, c = -M[2] / det, d = M[0] / det;
  return [a, b, c, d, -(M[4] * a + M[5] * c), -(M[4] * b + M[5] * d)];
};
export const apply = (M, x, y) => [x * M[0] + y * M[2] + M[4], x * M[1] + y * M[3] + M[5]];
export const fmt = (M) => M.map((v) => +(+v).toFixed(6)).join(' ');

const PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);
const SHOW = new Set(['Tj', 'TJ', "'", '"']);

/**
 * Пройти операторы с отслеживанием состояния.
 * hooks.path({start, end, op, ctm, pts, lw, clip}) — для каждого закрашивания пути (кроме n);
 *   start/end — индексы первого оператора построения и оператора закрашивания.
 * hooks.show({index, ctm, glyphs:[{x,y}] | null}) — для каждого показа текста (точки в пространстве PDF).
 * hooks.op(index, state) — перед каждым оператором.
 * fontWidth(name) → {bytes, width(code)} | null — для вычисления продвижения по строке.
 */
export function interpret(ops, hooks = {}, fontWidth = () => null, ctm0 = IDENTITY) {
  const stack = [];
  let g = { ctm: ctm0, lw: 1, font: null, size: 0, Tc: 0, Tw: 0, Tz: 100, TL: 0, Ts: 0 };
  let inText = false, Tm = IDENTITY, Tlm = IDENTITY, tmKnown = true;
  let pathStart = -1, pts = [], clip = false;
  const text = () => ({ inText, Tm, Tlm, tmKnown });
  const nextLine = (tx, ty) => { Tlm = concat([1, 0, 0, 1, tx, ty], Tlm); Tm = Tlm; tmKnown = true; };
  const showStr = (bytes, glyphs) => {
    const fw = g.font ? fontWidth(g.font) : null;
    if (!fw) { tmKnown = false; return; }
    const Th = g.Tz / 100;
    for (let k = 0; k + fw.bytes <= bytes.length; k += fw.bytes) {
      let code = 0;
      for (let b = 0; b < fw.bytes; b++) code = code * 256 + bytes[k + b];
      if (glyphs) glyphs.push(apply(concat(Tm, g.ctm), 0, g.Ts));
      const w0 = fw.width(code) / 1000;
      const tx = (w0 * g.size + g.Tc + (fw.bytes === 1 && code === 32 ? g.Tw : 0)) * Th;
      Tm = concat([1, 0, 0, 1, tx, 0], Tm);
    }
  };
  ops.forEach((o, idx) => {
    hooks.op?.(idx, { g, ...text() });
    const a = o.args;
    const num = (k) => (typeof a[k] === 'number' ? a[k] : 0);
    switch (o.op) {
      case 'q': stack.push(g); g = { ...g }; break;
      case 'Q': if (stack.length) g = stack.pop(); break;
      case 'cm': g = { ...g, ctm: concat([num(0), num(1), num(2), num(3), num(4), num(5)], g.ctm) }; break;
      case 'w': g = { ...g, lw: num(0) }; break;
      case 'm': case 'l': case 're': case 'c': case 'v': case 'y': case 'h':
        if (pathStart < 0) { pathStart = idx; pts = []; clip = false; }
        if (o.op === 're') { const [x, y, w, h] = [num(0), num(1), num(2), num(3)]; pts.push([x, y], [x + w, y + h]); }
        else for (let k = 0; k + 1 < a.length; k += 2) pts.push([num(k), num(k + 1)]);
        break;
      case 'W': case 'W*': clip = true; break;
      case 'BT': inText = true; Tm = Tlm = IDENTITY; tmKnown = true; break;
      case 'ET': inText = false; break;
      case 'Tf': g = { ...g, font: a[0]?.name ?? null, size: num(1) }; break;
      case 'Tc': g = { ...g, Tc: num(0) }; break;
      case 'Tw': g = { ...g, Tw: num(0) }; break;
      case 'Tz': g = { ...g, Tz: num(0) }; break;
      case 'TL': g = { ...g, TL: num(0) }; break;
      case 'Ts': g = { ...g, Ts: num(0) }; break;
      case 'Td': nextLine(num(0), num(1)); break;
      case 'TD': g = { ...g, TL: -num(1) }; nextLine(num(0), num(1)); break;
      case 'Tm': Tlm = Tm = [num(0), num(1), num(2), num(3), num(4), num(5)]; tmKnown = true; break;
      case 'T*': nextLine(0, -g.TL); break;
      case 'Do': hooks.xobject?.({ index: idx, name: a[0]?.name, ctm: g.ctm }); break;
      default:
        if (PAINT.has(o.op)) {
          if (o.op !== 'n' && pathStart >= 0) hooks.path?.({ start: pathStart, end: idx, op: o.op, ctm: g.ctm, pts, lw: g.lw, clip });
          pathStart = -1; pts = []; clip = false;
        } else if (SHOW.has(o.op)) {
          if (o.op === "'") nextLine(0, -g.TL);
          if (o.op === '"') { g = { ...g, Tw: num(0), Tc: num(1) }; nextLine(0, -g.TL); }
          const glyphs = hooks.show ? [] : null;
          const items = o.op === 'TJ' ? (Array.isArray(a[0]) ? a[0] : []) : [a[a.length - 1]];
          for (const it of items) {
            if (typeof it === 'number') { Tm = concat([1, 0, 0, 1, (-it / 1000) * g.size * (g.Tz / 100), 0], Tm); continue; }
            if (it?.str) showStr(it.str, glyphs);
          }
          hooks.show?.({ index: idx, ctm: g.ctm, glyphs: tmKnown ? glyphs : null });
        }
    }
  });
}

/** Сериализовать текстовый оператор назад не нужно: правим поток вставками по позициям. */
export function splice(src, edits) {
  // edits: [{at, del = 0, ins}] — применяем с конца
  const sorted = [...edits].sort((x, y) => y.at - x.at);
  let out = src;
  for (const e of sorted) out = out.slice(0, e.at) + e.ins + out.slice(e.at + (e.del ?? 0));
  return out;
}
