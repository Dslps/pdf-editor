// Путь к Chrome для браузерных проверок: переменная CHROME или стандартное место установки.
import fs from 'node:fs';
const CANDIDATES = {
  win32: [
    `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};
export function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const found = (CANDIDATES[process.platform] ?? CANDIDATES.linux).find((p) => p && fs.existsSync(p));
  if (!found) {
    console.error('Не найден Chrome/Edge. Укажите путь: CHROME=путь/к/chrome node e2e/…');
    process.exit(1);
  }
  return found;
}
