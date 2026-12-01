// Drive a headless Chrome over the DevTools protocol: real phone metrics,
// scripted scrolling, screenshots, console errors. No dependencies.
//
//   node cdp.mjs <plan.json>
//
// plan: { url, width, height, scale, mobile, out, steps: [{ name, js?, wait? }] }

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const plan = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const port = 9300 + Math.floor(process.pid % 500);
const chrome = spawn(
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${plan.profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
let id = 0;
const pending = new Map();
const events = [];

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
}

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

try {
  ws = new WebSocket(await connect());
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      events.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      events.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    } else if (msg.method === 'Log.entryAdded') {
      events.push(`log.${msg.params.entry.level}: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    }
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: plan.width,
    height: plan.height,
    deviceScaleFactor: plan.scale || 2,
    mobile: !!plan.mobile,
  });
  if (plan.mobile) {
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
  }
  if (plan.reducedMotion) {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  }
  await send('Page.navigate', { url: plan.url });
  await sleep(plan.settle || 2500);

  mkdirSync(plan.out, { recursive: true });
  const report = {};
  for (const step of plan.steps) {
    // Real input, as the browser would deliver it: a wheel turn, a key press, a click.
    if (step.wheel) {
      for (let i = 0; i < (step.wheel.times || 1); i++) {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: step.wheel.x ?? 600, y: step.wheel.y ?? 400, deltaX: 0, deltaY: step.wheel.deltaY });
        await sleep(60);
      }
    }
    if (step.key) {
      const codes = { PageDown: 34, PageUp: 33, Space: 32, ArrowDown: 40, End: 35, Home: 36 };
      const key = step.key === 'Space' ? ' ' : step.key;
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: step.key, windowsVirtualKeyCode: codes[step.key] });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: step.key, windowsVirtualKeyCode: codes[step.key] });
    }
    if (step.move) {
      // Pointer movement only, no press: for looking at hover states and the cursor.
      for (const p of [].concat(step.move)) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
        await sleep(p.wait ?? 16);
      }
    }
    if (step.click) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: step.click.x, y: step.click.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: step.click.x, y: step.click.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: step.click.x, y: step.click.y, button: 'left', clickCount: 1 });
    }
    if (step.settle) await sleep(step.settle);
    if (step.js) report[step.name] = await evaluate(step.js);
    await sleep(step.wait ?? 700);
    if (step.shot !== false) {
      const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: plan.quality || 72 });
      writeFileSync(`${plan.out}/${step.name}.jpg`, Buffer.from(data, 'base64'));
    }
  }
  console.log(JSON.stringify({ report, events }, null, 1));
} finally {
  try {
    ws?.close();
  } catch {
    /* closing */
  }
  chrome.kill();
}
