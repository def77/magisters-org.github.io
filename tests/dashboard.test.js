import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const root = new URL('../', import.meta.url);
const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => path && existsSync(path));

test('Chrome: scan, coupon, executable size, manual scenario, alert and targeted recheck', { timeout: 45_000 }, async t => {
  if (!chrome && !process.env.CI) return t.skip('Set CHROME_BIN to run the browser test');
  assert.ok(chrome, 'Chrome is required in CI');
  const profile = await mkdtemp(join(tmpdir(), 'arb-ui-'));
  const { promise: result, resolve, reject } = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/result' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        res.end();
        resolve(JSON.parse(body));
        return;
      }
      const path = req.url === '/' ? 'index.html' : req.url.slice(1);
      if (!/^(index\.html|tests\/fixtures\/dashboard-browser\.js|js\/[\w-]+\.js|css\/style\.css|icons\/icon\.svg)$/.test(path)) {
        res.writeHead(404).end(); return;
      }
      let data = await readFile(new URL(path, root), 'utf8');
      if (path === 'index.html') data = data.replace('src="js/app.js"', 'src="/tests/fixtures/dashboard-browser.js"');
      const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : 'image/svg+xml';
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(data);
    } catch (error) { res.writeHead(500).end(); reject(error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const proc = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking',
    '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile,
    'http://127.0.0.1:' + server.address().port], { stdio: 'ignore' });
  const closed = once(proc, 'close');
  proc.once('error', reject);
  proc.once('exit', code => reject(new Error('Chrome exited: ' + code)));
  t.after(async () => {
    proc.kill(); await closed;
    server.closeAllConnections(); server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  const timer = setTimeout(() => reject(new Error('Chrome did not report the result')), 30_000);
  try { assert.deepEqual(await result, { ok: true }); } finally { clearTimeout(timer); }
});
