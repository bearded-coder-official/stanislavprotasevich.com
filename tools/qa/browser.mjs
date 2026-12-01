// A small DevTools-protocol driver for headless Chrome: real device metrics and
// real input (wheel, keys, pointer moves, presses, clicks, touch), screenshots,
// console and network logs. No dependencies.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export { sleep };

export class Browser {
  static async launch({ scrollbars = false } = {}) {
    const b = new Browser();
    b.profile = mkdtempSync(join(tmpdir(), 'sprime-qa-'));
    b.port = 9400 + Math.floor(Math.random() * 400);
    const args = [
      '--headless=new',
      `--remote-debugging-port=${b.port}`,
      `--user-data-dir=${b.profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1440,900',
      'about:blank',
    ];
    if (!scrollbars) args.push('--hide-scrollbars');
    b.proc = spawn(CHROME, args, { stdio: 'ignore' });
    for (let i = 0; i < 80; i++) {
      try {
        const v = await (await fetch(`http://127.0.0.1:${b.port}/json/version`)).json();
        b.ws = new WebSocket(v.webSocketDebuggerUrl);
        await new Promise((res, rej) => {
          b.ws.onopen = res;
          b.ws.onerror = rej;
        });
        break;
      } catch {
        await sleep(150);
      }
    }
    if (!b.ws) throw new Error('Chrome did not start');
    b.id = 0;
    b.pending = new Map();
    b.listeners = new Map();
    b.ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && b.pending.has(msg.id)) {
        const p = b.pending.get(msg.id);
        b.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        const l = b.listeners.get(msg.sessionId);
        if (l) l(msg.method, msg.params);
      }
    };
    return b;
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const n = ++this.id;
      this.pending.set(n, { resolve, reject, method });
      const m = { id: n, method, params };
      if (sessionId) m.sessionId = sessionId;
      this.ws.send(JSON.stringify(m));
    });
  }

  async page(opts = {}) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const p = new Page(this, targetId, sessionId);
    this.listeners.set(sessionId, (m, params) => p.on(m, params));
    await p.setup(opts);
    return p;
  }

  async close() {
    try {
      this.ws.close();
    } catch {
      /* closing */
    }
    this.proc.kill();
    await sleep(200);
    try {
      rmSync(this.profile, { recursive: true, force: true });
    } catch {
      /* Chrome may still hold a file */
    }
  }
}

const KEYS = {
  PageDown: 34, PageUp: 33, ' ': 32, Space: 32, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
  End: 35, Home: 36, Escape: 27, Tab: 9, Enter: 13, Backspace: 8,
};

export class Page {
  constructor(browser, targetId, sessionId) {
    this.b = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.console = [];
    this.requests = [];
    this.responses = new Map();
    this.pointer = { x: 0, y: 0 };
    this.buttons = 0;
  }

  send(method, params) {
    return this.b.send(method, params, this.sessionId);
  }

  on(method, p) {
    if (method === 'Runtime.consoleAPICalled') {
      this.console.push({ type: p.type, text: p.args.map((a) => a.value ?? a.description ?? '').join(' ') });
    } else if (method === 'Runtime.exceptionThrown') {
      this.console.push({ type: 'exception', text: p.exceptionDetails.exception?.description || p.exceptionDetails.text });
    } else if (method === 'Log.entryAdded') {
      this.console.push({ type: `log.${p.entry.level}`, text: `${p.entry.text} ${p.entry.url || ''}` });
    } else if (method === 'Page.screencastFrame') {
      // blank: nothing brighter than the ground below the bar (the top 12% of the frame)
      let blank = true;
      try {
        const img = decodePNG(Buffer.from(p.data, 'base64'));
        for (let y = Math.ceil(img.h * 0.12); y < img.h && blank; y++)
          for (let x = 0; x < img.w; x++) {
            const k = (y * img.w + x) * 4;
            if (img.d[k] + img.d[k + 1] + img.d[k + 2] > 120) {
              blank = false;
              break;
            }
          }
      } catch {
        blank = false;
      }
      this.painted?.push({ y: p.metadata.scrollOffsetY, t: p.metadata.timestamp, blank });
      this.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    } else if (method === 'Network.requestWillBeSent') {
      this.requests.push({ id: p.requestId, url: p.request.url, range: p.request.headers.Range || p.request.headers.range || '', t: Date.now() });
    } else if (method === 'Network.dataReceived') {
      const r = this.responses.get(p.requestId) || { bytes: 0 };
      r.bytes += p.dataLength || 0;
      this.responses.set(p.requestId, r);
    } else if (method === 'Network.loadingFinished') {
      const r = this.responses.get(p.requestId) || { bytes: 0 };
      r.encoded = p.encodedDataLength;
      this.responses.set(p.requestId, r);
    }
  }

  async setup({ width = 1440, height = 900, scale = 1, mobile = false, touch = false, reduced = false, noscript = false, init } = {}) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Log.enable');
    await this.send('Network.enable');
    await this.send('Network.setCacheDisabled', { cacheDisabled: false });
    await this.metrics({ width, height, scale, mobile });
    if (touch || mobile) {
      await this.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await this.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
    }
    this.touch = touch || mobile;
    await this.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' },
        ...(this.touch ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }, { name: 'any-hover', value: 'none' }, { name: 'any-pointer', value: 'coarse' }] : []),
      ],
    });
    if (noscript) await this.send('Emulation.setScriptExecutionDisabled', { value: true });
    if (init) await this.send('Page.addScriptToEvaluateOnNewDocument', { source: init });
  }

  async metrics({ width, height, scale = 1, mobile = false }) {
    this.size = { width, height };
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile, screenWidth: width, screenHeight: height });
  }

  async goto(url, { wait = 'load', settle = 300, frames = true } = {}) {
    const loaded = new Promise((res) => {
      const prev = this.on.bind(this);
      this.on = (m, p) => {
        prev(m, p);
        if (m === 'Page.loadEventFired') {
          this.on = prev;
          res();
        }
      };
    });
    await this.send('Page.navigate', { url });
    if (wait === 'load') await loaded;
    if (frames) await this.frames(2);
    await sleep(settle);
  }

  async reload() {
    const loaded = new Promise((res) => {
      const prev = this.on.bind(this);
      this.on = (m, p) => {
        prev(m, p);
        if (m === 'Page.loadEventFired') {
          this.on = prev;
          res();
        }
      };
    });
    await this.send('Page.reload', {});
    await loaded;
  }

  /** Record the scroll offset of every frame the compositor paints, until stopPaints(). */
  async startPaints() {
    this.painted = [];
    await this.send('Page.startScreencast', { format: 'png', maxWidth: 320, maxHeight: 200, everyNthFrame: 1 });
  }

  async stopPaints() {
    await this.send('Page.stopScreencast');
    const out = this.painted;
    this.painted = null;
    return out;
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  in: ${expression.slice(0, 200)}`);
    return r.result.value;
  }

  /** Wait for n animation frames of the page. */
  frames(n = 1) {
    return this.eval(`new Promise((res) => { let k = ${n}; const f = () => (--k <= 0 ? res(true) : requestAnimationFrame(f)); requestAnimationFrame(f); })`);
  }

  async until(expression, { timeout = 5000, every = 50, what } = {}) {
    const end = Date.now() + timeout;
    let v;
    while (Date.now() < end) {
      v = await this.eval(expression);
      if (v) return v;
      await sleep(every);
    }
    throw new Error(`timed out waiting for ${what || expression}`);
  }

  get y() {
    return this.eval('window.scrollY');
  }

  // ---- input ----

  async move(x, y, { steps = 1 } = {}) {
    const { x: x0, y: y0 } = this.pointer;
    for (let i = 1; i <= steps; i++) {
      const px = x0 + ((x - x0) * i) / steps;
      const py = y0 + ((y - y0) * i) / steps;
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, buttons: this.buttons, button: this.buttons ? 'left' : 'none' });
    }
    this.pointer = { x, y };
  }

  async press(x = this.pointer.x, y = this.pointer.y) {
    if (x !== this.pointer.x || y !== this.pointer.y) await this.move(x, y);
    this.buttons = 1;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  }

  async release(x = this.pointer.x, y = this.pointer.y) {
    this.buttons = 0;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    this.pointer = { x, y };
  }

  async click(x, y) {
    if (this.touch) return this.tap(x, y);
    await this.move(x, y);
    await this.press(x, y);
    await this.release(x, y);
  }

  async tap(x, y) {
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  /** A swipe on a touch screen: the finger moves from y0 to y1. */
  async swipe(x, y0, y1, { steps = 12, ms = 12 } = {}) {
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
    for (let i = 1; i <= steps; i++) {
      await this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + ((y1 - y0) * i) / steps }] });
      await sleep(ms);
    }
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  async wheel(deltaY, { x = this.pointer.x || 700, y = this.pointer.y || 450, deltaX = 0 } = {}) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
  }

  async key(key, { shift = false } = {}) {
    const k = key === 'Space' ? ' ' : key;
    const code = { ' ': 'Space', Space: 'Space' }[key] || key;
    const vk = KEYS[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const modifiers = shift ? 8 : 0;
    const text = k.length === 1 ? k : k === 'Enter' ? '\r' : undefined;
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  }

  async type(text) {
    for (const ch of text) await this.send('Input.insertText', { text: ch });
  }

  // ---- looking ----

  /** A clip given in viewport coordinates, as the protocol wants it: in page coordinates. */
  async pageClip(clip) {
    const m = await this.send('Page.getLayoutMetrics');
    const v = m.cssVisualViewport || m.visualViewport;
    return { ...clip, x: clip.x + v.pageX, y: clip.y + v.pageY, scale: 1 };
  }

  async shot(path, { clip } = {}) {
    const params = { format: path.endsWith('.png') ? 'png' : 'jpeg', quality: 80 };
    if (clip) params.clip = await this.pageClip(clip);
    const { data } = await this.send('Page.captureScreenshot', params);
    writeFileSync(path, Buffer.from(data, 'base64'));
  }

  /** RGBA pixels of a screen region, as the compositor drew it (with the cursor and every layer). */
  async pixels(clip) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', clip: await this.pageClip(clip) });
    return decodePNG(Buffer.from(data, 'base64'));
  }

  errors() {
    return this.console.filter((c) => c.type === 'exception' || c.type === 'error' || c.type === 'warning' || c.type === 'log.error' || c.type === 'log.warning');
  }

  async close() {
    await this.b.send('Target.closeTarget', { targetId: this.targetId });
  }
}

/** A minimal PNG decoder (8-bit RGB or RGBA, no interlace): what Chrome's screenshots are. */
export function decodePNG(buf) {
  let p = 8;
  let w = 0;
  let h = 0;
  let type = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const kind = buf.toString('ascii', p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (kind === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      type = body[9];
    } else if (kind === 'IDAT') idat.push(body);
    p += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = new Uint8Array(w * h * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      out[(y * w + x) * 4] = cur[x * bpp];
      out[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
      out[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
      out[(y * w + x) * 4 + 3] = bpp === 4 ? cur[x * bpp + 3] : 255;
    }
    prev = cur;
  }
  return { w, h, d: out };
}
