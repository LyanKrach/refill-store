import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require(path.resolve('node_modules/ws'));

const CHROME_EXE = path.resolve(
  'node_modules/.remotion/chrome-headless-shell/158.0.8127.2-remotion-v3/win64/chrome-headless-shell-win64/chrome-headless-shell.exe',
);
const OUT_DIR = path.resolve('public/captures');
fs.mkdirSync(OUT_DIR, { recursive: true });

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refill-cdp-'));
const port = 9233;

const proc = spawn(
  CHROME_EXE,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--hide-scrollbars',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const target = list.find((t) => t.type === 'page');
      if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error('Chrome CDP no respondió');
}

function createCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const send = async (method, params = {}) => {
    await ready;
    const reqId = ++id;
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      ws.send(JSON.stringify({ id: reqId, method, params }));
    });
  };

  return { send, close: () => ws.close() };
}

async function capture(cdp, filename, width, height, scale = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: width < 600,
  });
  await sleep(700);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT_DIR, filename), Buffer.from(data, 'base64'));
  console.log('Saved', filename);
}

try {
  const wsUrl = await getWsUrl();
  const cdp = createCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // 1. Desktop Web Home
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: 'https://recargasrefillstore.com/' });
  await sleep(4500);

  // Cerrar el modal de avisos ("Entendido") para mostrar la web limpia
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const entendido = btns.find(b => /entendido/i.test(b.textContent || ''));
      if (entendido) entendido.click();
    })()`,
  });
  await sleep(800);
  await capture(cdp, 'web-home.png', 1280, 820, 1);

  // 2. Desktop Web scrolled to catálogo de juegos
  await cdp.send('Runtime.evaluate', {
    expression: 'window.scrollTo({ top: 680, behavior: "instant" });',
  });
  await sleep(1000);
  await capture(cdp, 'web-catalog.png', 1280, 820, 1);

  // 3. Mobile App Home
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 412,
    height: 860,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send('Runtime.evaluate', {
    expression: 'window.scrollTo({ top: 0, behavior: "instant" });',
  });
  await sleep(900);
  await capture(cdp, 'app-home.png', 412, 860, 2);

  // 4. Mobile App Game detail (Free Fire / catálogo interactivo)
  const clicked = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const link = document.querySelector('a[href*="/juego/"]');
      if (link) { link.click(); return link.getAttribute('href'); }
      return null;
    })()`,
    returnByValue: true,
  });
  console.log('Clicked game:', clicked?.result?.value);
  await sleep(2500);

  // Por si reaparece modal en ruta interna, cerrarlo también
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const entendido = btns.find(b => /entendido/i.test(b.textContent || ''));
      if (entendido) entendido.click();
    })()`,
  });
  await sleep(600);
  await capture(cdp, 'app-game.png', 412, 860, 2);

  // 5. Mobile App scrolled down inside game (ID + paquetes reales)
  await cdp.send('Runtime.evaluate', {
    expression: 'window.scrollTo({ top: 420, behavior: "instant" });',
  });
  await sleep(800);
  await capture(cdp, 'app-packages.png', 412, 860, 2);

  cdp.close();
} finally {
  proc.kill();
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
