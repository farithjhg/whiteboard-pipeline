// Work that outlives the page and the App: a render runs on its own and is
// followed again after a restart; other tasks come back "interrupted".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startServer, Tasks } from '../src/ui/server.js';
import { Store } from '../src/store.js';
import { toMarkdown } from '../src/review.js';
import { renderFiles, liveRender } from '../src/renderer.js';
import { tmpDir, makeCfg, scriptJson } from './helpers.js';

const SOURCE = { id: 'abc', title: 'Why do we shiver', channelTitle: 'x', views: 2_000_000, seconds: 300, publishedAt: '2019-01-01T00:00:00Z', query: 'q' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function channel() {
  const root = tmpDir();
  const cfg = makeCfg(root, { render: { python: process.execPath, voice: 'Hugh' } });
  const store = new Store(cfg.paths.data);
  let job = store.create({ source: SOURCE, research: { score: 3 } });
  job = store.update(job.id, { stage: 'approved', script: scriptJson({ script: 'Short words here.' }) });
  fs.mkdirSync(path.join(cfg.paths.output, job.id), { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.output, job.id, 'script.md'), toMarkdown(job));
  return { cfg, job };
}

async function until(fn, ms = 8000) {
  for (let t = 0; t < ms; t += 50) {
    const v = fn();
    if (v) return v;
    await wait(50);
  }
  throw new Error('timed out');
}

test('a render runs on its own: its output reaches the task through render.log, its lock goes when it ends', async () => {
  const { cfg, job } = channel();
  // The real sh wrapper, with a stand-in for render.py.
  const spawnImpl = (cmd, args, opts) => spawn(cmd, [...args.slice(0, 3), '/bin/sh', '-c', 'echo "draw 01: passed"; sleep 0.3; echo "Done in 0.1 min"'], opts);
  const { server, app, port } = await startServer({ cfg, port: 0, spawnImpl });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'render', id: job.id }) });
    const { id } = await res.json();
    assert.ok(liveRender(cfg, job.id), 'locked while it runs');
    const t = await until(() => (app.tasks.items.get(id).status !== 'running' ? app.tasks.items.get(id) : null));
    assert.equal(t.status, 'done');
    assert.ok(t.log.includes('draw 01: passed') && t.log.includes('Done in 0.1 min'));
    assert.ok(!fs.existsSync(renderFiles(cfg, job.id).lock));
    assert.equal(fs.readFileSync(renderFiles(cfg, job.id).exit, 'utf8').trim(), '0');
  } finally {
    server.close();
    app.stopActivity?.();
  }
});

test('an App started while a render runs follows it to its end, and will not start a second one', async () => {
  const { cfg, job } = channel();
  const f = renderFiles(cfg, job.id);
  fs.mkdirSync(f.dir, { recursive: true });
  fs.writeFileSync(f.log, 'draw 01: passed\n');
  // A render started by an earlier App: on its own, writing its log.
  const child = spawn('/bin/sh', ['-c', `sleep 0.6; echo "Done in 9 min" >>"${f.log}"; echo 0 >"${f.exit}"`], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.writeFileSync(f.lock, JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  const { server, app, port } = await startServer({ cfg, port: 0 });
  try {
    const t = [...app.tasks.items.values()].find((x) => x.jobId === job.id);
    assert.equal(t.status, 'running');
    assert.match(t.label, /followed again/);
    const again = await fetch(`http://127.0.0.1:${port}/api/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'render', id: job.id }) });
    assert.equal(again.status, 409, 'no second render of the same video');
    await until(() => t.status !== 'running');
    assert.equal(t.status, 'done');
    assert.deepEqual(t.log, ['draw 01: passed', 'Done in 9 min']);
  } finally {
    server.close();
    app.stopActivity?.();
  }
});

test('the task list outlives the App: a task cut off comes back interrupted, with what it was asked', async () => {
  const file = path.join(tmpDir(), 'tasks.json');
  const a = new Tasks({ file });
  const t = a.start({ action: 'draft', jobId: 'v1', label: 'Write script v1', params: { action: 'draft', id: 'v1' } }, (append) => {
    append('Writing...');
    return new Promise(() => {}); // the App stops before it ends
  });
  await wait(20);
  a.save(true);
  const b = new Tasks({ file });
  const back = b.items.get(t.id);
  assert.equal(back.status, 'interrupted');
  assert.deepEqual(back.params, { action: 'draft', id: 'v1' });
  assert.deepEqual(back.log, ['Writing...']);
  assert.equal(b.start({ action: 'x', label: 'x' }, async () => {}).id, 't2', 'ids go on from the saved ones');
});
