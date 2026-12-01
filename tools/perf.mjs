// Load-performance measurement without Lighthouse: headless Chrome over the DevTools protocol,
// a cold cache, Lighthouse's throttling, and the page's own performance entries.
//
//   node tools/perf.mjs <url> <label> [runs=3] > row.json
//
// Desktop 1350x940 (40 ms, 10 Mbps, CPU 1x) and mobile 412x823 (DevTools "Slow 4G" as Lighthouse applies it:
// 562.5 ms, 1.47 Mbps down, CPU 4x). Records LCP, CLS, FCP, TBT from long tasks (sum of the part over 50 ms,
// between FCP and the end of the window), bytes transferred and requests. The median run of each is kept.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [url, label = 'run', runsArg = '3'] = process.argv.slice(2);
const runs = Number(runsArg);

const profiles = {
  desktop: { width: 1350, height: 940, scale: 1, mobile: false, cpu: 1, latency: 40, down: 10240, up: 10240 },
  mobile: { width: 412, height: 823, scale: 1.75, mobile: true, cpu: 4, latency: 562.5, down: 1474.56, up: 675 },
};

const observer = `
  window.__perf = { lcp: 0, lcpEl: '', cls: 0, fcp: 0, long: [] };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) { __perf.lcp = e.startTime; __perf.lcpEl = (e.element && (e.element.currentSrc || e.element.tagName)) || e.url || ''; } }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) __perf.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') __perf.fcp = e.startTime; }).observe({ type: 'paint', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) __perf.long.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
`;

async function once(name, p) {
  const port = 9600 + Math.floor(Math.random() * 300);
  const dir = mkdtempSync(join(tmpdir(), 'perf-'));
  const chrome = spawn(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', 'about:blank'],
    { stdio: 'ignore' },
  );
  let ws;
  let id = 0;
  const pending = new Map();
  const reqs = new Map();
  let bytes = 0;
  let done = 0;
  try {
    let wsUrl;
    for (let i = 0; i < 50 && !wsUrl; i++) {
      try {
        wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl;
      } catch {
        /* not up yet */
      }
      if (!wsUrl) await sleep(200);
    }
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const n = ++id;
        pending.set(n, { resolve, reject });
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && pending.has(msg.id)) {
        const q = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? q.reject(new Error(msg.error.message)) : q.resolve(msg.result);
      } else if (msg.method === 'Network.requestWillBeSent') {
        reqs.set(msg.params.requestId, msg.params.request.url);
      } else if (msg.method === 'Network.loadingFinished') {
        bytes += msg.params.encodedDataLength;
        done++;
      } else if (msg.method === 'Network.loadingFailed') {
        done++;
      }
    };
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Network.emulateNetworkConditions', {
      offline: false,
      latency: p.latency,
      downloadThroughput: (p.down * 1024) / 8,
      uploadThroughput: (p.up * 1024) / 8,
    });
    await send('Emulation.setCPUThrottlingRate', { rate: p.cpu });
    await send('Emulation.setDeviceMetricsOverride', { width: p.width, height: p.height, deviceScaleFactor: p.scale, mobile: p.mobile });
    if (p.mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: observer });
    await send('Page.navigate', { url });
    await sleep(p.mobile ? 15000 : 7000); // the page settles; nothing on it starts loading by itself later
    const r = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({ ...__perf, load: performance.timing.loadEventEnd - performance.timing.navigationStart })',
      returnByValue: true,
    });
    const v = JSON.parse(r.result.value);
    const tbt = v.long.filter(([s]) => s >= v.fcp).reduce((a, [, d]) => a + Math.max(0, d - 50), 0);
    return { profile: name, lcp: Math.round(v.lcp), lcpEl: v.lcpEl.replace(/^https?:\/\/[^/]+/, ''), cls: +v.cls.toFixed(4), fcp: Math.round(v.fcp), tbt: Math.round(tbt), longTasks: v.long.length, load: v.load, kb: Math.round(bytes / 1024), requests: reqs.size, urls: [...new Set(reqs.values())].map((u) => u.replace(/^https?:\/\/[^/]+/, '')) };
  } finally {
    try {
      ws?.close();
    } catch {
      /* closing */
    }
    chrome.kill();
    await sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const out = [];
for (const [name, p] of Object.entries(profiles)) {
  const all = [];
  for (let i = 0; i < runs; i++) all.push(await once(name, p));
  const m = { label, profile: name, runs };
  for (const k of ['lcp', 'cls', 'fcp', 'tbt', 'longTasks', 'load', 'kb', 'requests']) m[k] = median(all.map((x) => x[k]));
  m.lcpEl = all[0].lcpEl;
  m.urls = all[0].urls;
  out.push(m);
}
console.log(JSON.stringify(out, null, 1));
