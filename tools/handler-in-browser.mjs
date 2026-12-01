#!/usr/bin/env node
// Checks that the site handler (src/site-handler.ts, #339) runs in a real browser with no bundler
// and no shims: in a page, and behind a module service worker.
//
//   npm run build && node tools/handler-in-browser.mjs
//
// It serves lib/src/ on a loopback port, opens a page in headless Chrome (`$CHROME`, else the
// usual install paths) with a throwaway profile, and prints what the handler answered there. The
// exit code is 0 when every answer is the expected one. Not part of `npm test`: it needs Chrome.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'src');
if (!fs.existsSync(path.join(lib, 'site-handler.js'))) {
  console.error('lib/src/site-handler.js is missing: run `npm run build` first');
  process.exit(2);
}
const chrome = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && fs.existsSync(p));
if (!chrome) {
  console.error('no Chrome found: set CHROME to its executable');
  process.exit(2);
}

const FILES = `[['/index.html', enc('<h1>home</h1>')], ['/about.html', enc('about page')], ['/404.html', enc('custom 404')], ['/big.txt', enc('abc '.repeat(600))], ['/_redirects', enc('/old /about 301\\n')], ['/_headers', enc('/about\\n  X-From-Headers: yes\\n')]]`;
const page = `<!doctype html><meta charset="utf-8"><title>site handler</title>
<script type="module">
const log = [];
try {
  const { createSiteHandler, siteTreeFromFiles } = await import('/lib/site-handler.js');
  const enc = (s) => new TextEncoder().encode(s);
  const handle = createSiteHandler(await siteTreeFromFiles(${FILES}), { compress: true, isolate: 'require-corp' });
  for (const [target, headers] of [['/', {}], ['/about', {}], ['/old', {}], ['/nope', {}], ['/big.txt', { range: 'bytes=0-3' }], ['/big.txt', { 'if-none-match': '*' }]]) {
    const res = await handle(new Request(location.origin + target, { headers }));
    log.push(['page ' + target, res.status, res.headers.get('location') ?? res.headers.get('x-from-headers') ?? res.headers.get('content-range') ?? res.headers.get('cross-origin-embedder-policy'), (await res.text()).slice(0, 20)]);
  }
  log.push(['globals', typeof Buffer, typeof process, typeof require]);
  // The same handler behind a service worker: what the page fetches under /site/ comes from the tree.
  const reg = await navigator.serviceWorker.register('/sw.js', { type: 'module', scope: '/site/' });
  await new Promise((ok) => { const w = reg.installing ?? reg.waiting ?? reg.active; if (w.state === 'activated') ok(); else w.addEventListener('statechange', () => w.state === 'activated' && ok()); });
  const frame = document.createElement('iframe');
  frame.src = '/site/about';
  await new Promise((ok) => { frame.onload = ok; document.body.append(frame); });
  log.push(['worker /site/about', 200, null, frame.contentDocument.body.textContent]);
  const missing = await frame.contentWindow.fetch('/site/nope');
  log.push(['worker /site/nope', missing.status, null, await missing.text()]);
  const moved = await frame.contentWindow.fetch('/site/old');
  log.push(['worker /site/old', moved.status, moved.redirected ? new URL(moved.url).pathname : null, await moved.text()]);
} catch (e) { log.push(['error', String(e), e.stack ?? '', '']); }
await fetch('/report', { method: 'POST', body: JSON.stringify(log) });
</script>`;
const worker = `import { createSiteHandler, siteTreeFromFiles } from '/lib/site-handler.js';
const enc = (s) => new TextEncoder().encode(s);
const ready = siteTreeFromFiles(${FILES}).then((tree) => createSiteHandler(tree, { base: '/site/' }));
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => e.respondWith(ready.then((handle) => handle(e.request))));
`;
const EXPECTED = [
  ['page /', 200, 'require-corp', '<h1>home</h1>'],
  ['page /about', 200, 'yes', 'about page'],
  ['page /old', 301, '/about', ''],
  ['page /nope', 404, 'require-corp', 'custom 404'],
  ['page /big.txt', 206, 'bytes 0-3/2400', 'abc '],
  ['page /big.txt', 304, 'require-corp', ''],
  ['globals', 'undefined', 'undefined', 'undefined'],
  ['worker /site/about', 200, null, 'about page'],
  ['worker /site/nope', 404, null, 'custom 404'],
  ['worker /site/old', 200, '/site/about', 'about page'],
];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sitefile-handler-browser-'));
let browser;
const done = (code) => {
  browser?.kill();
  server.close();
  server.closeAllConnections();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  process.exit(code);
};
const server = http.createServer((req, res) => {
  const u = (req.url ?? '/').split('?')[0];
  if (u === '/report') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.end('ok');
      const log = JSON.parse(body);
      for (const line of log) console.log(JSON.stringify(line));
      const ok = JSON.stringify(log) === JSON.stringify(EXPECTED);
      console.log(ok ? 'OK: the handler answered as expected in the browser' : `FAILED: expected\n${EXPECTED.map((l) => JSON.stringify(l)).join('\n')}`);
      done(ok ? 0 : 1);
    });
    return;
  }
  if (u === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  if (u === '/sw.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(worker);
  const file = u.startsWith('/lib/') && /^[a-z-]+\.js$/.test(u.slice(5)) ? path.join(lib, u.slice(5)) : undefined;
  if (file && fs.existsSync(file)) return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(fs.readFileSync(file));
  res.writeHead(404).end('not found');
});
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-port=0', url], { stdio: 'ignore' });
  setTimeout(() => {
    console.error('FAILED: the page did not report within 30 s');
    done(1);
  }, 30000).unref();
});
