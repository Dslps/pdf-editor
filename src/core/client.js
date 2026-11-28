// RPC-клиент к воркеру: pdf.call('method', ...args) -> Promise.
// Вызовы выполняются строго по очереди (MuPDF однопоточный, документ один).
export function createPdfClient() {
  const worker = new Worker(new URL('./pdf.worker.js', import.meta.url), { type: 'module' });
  let seq = 0;
  const pending = new Map();
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'Ошибка воркера'));
    pending.clear();
  };
  worker.postMessage({ id: 0, method: 'init', args: [new URL('fonts/', document.baseURI).href] });
  return {
    call(method, ...args) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        // байты копируем перед передачей, чтобы у вызывающего они не "пропали"
        const safeArgs = args.map((a) => (ArrayBuffer.isView(a) ? a.slice() : a));
        worker.postMessage({ id, method, args: safeArgs }, safeArgs.filter((a) => ArrayBuffer.isView(a)).map((a) => a.buffer));
      });
    },
    terminate: () => worker.terminate(),
  };
}
