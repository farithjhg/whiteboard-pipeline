import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { startServer } from '../src/ui/server.js';
import { Store } from '../src/store.js';
import { toMarkdown } from '../src/review.js';
import { tmpDir, makeCfg, scriptJson } from './helpers.js';

const SOURCE = { id: 'abc', title: 'Why do we shiver', channelTitle: 'x', views: 2_000_000, seconds: 300, publishedAt: '2019-01-01T00:00:00Z', query: 'q' };

async function setup({ fetchImpl, spawnImpl, stage = 'scripted' } = {}) {
  const root = tmpDir();
  const cfg = makeCfg(root, { render: { engine: 'local', python: process.execPath, voice: 'Hugh' } });
  const store = new Store(cfg.paths.data);
  let job = store.create({ source: SOURCE, research: { score: 3 } });
  job = store.update(job.id, { stage, script: scriptJson({ script: 'Short words here.' }), scriptMeta: { words: 3 } });
  fs.mkdirSync(path.join(cfg.paths.output, job.id), { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.output, job.id, 'script.md'), toMarkdown(job));
  const { server, app, port } = await startServer({ cfg, port: 0, fetchImpl, spawnImpl });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  const waitTask = async (id) => {
    for (let i = 0; i < 200; i++) {
      const t = app.tasks.items.get(id);
      if (t.status !== 'running') return t;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('task did not finish');
  };
  return { cfg, store, job, app, call, waitTask, port, close: () => new Promise((r) => server.close(r)) };
}

test('state lists jobs and the page is served', async () => {
  const s = await setup();
  try {
    const r = await s.call('GET', '/api/state');
    assert.equal(r.status, 200);
    assert.equal(r.json.jobs[0].id, s.job.id);
    assert.equal(r.json.config.engine, 'local');
    const page = await s.call('GET', '/');
    assert.match(page.text, /wbp studio/);
  } finally {
    await s.close();
  }
});

test('refuses other hosts, other sites and non-JSON posts', async () => {
  const s = await setup();
  try {
    // fetch() won't send a custom Host header; a DNS-rebinding page would.
    const status = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: s.port, path: '/api/state', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));
    assert.equal(status, 403);
    assert.equal((await s.call('POST', '/api/run', { action: 'research' }, { Origin: 'https://evil.example' })).status, 403);
    const res = await fetch(`http://127.0.0.1:${s.port}/api/run`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"action":"research"}' });
    assert.equal(res.status, 415);
  } finally {
    await s.close();
  }
});

test('approve keeps the review gate; ticking claims in the saved file lets it through', async () => {
  const s = await setup();
  try {
    let r = await s.call('POST', '/api/run', { action: 'approve', id: s.job.id });
    assert.equal(r.status, 202);
    let t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'failed');
    assert.match(t.error, /not ticked/);
    assert.equal(s.store.get(s.job.id).stage, 'scripted');

    const md = (await s.call('GET', `/api/jobs/${s.job.id}`)).json.scriptMd;
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: 'no title here' })).status, 400, 'unreadable script.md is refused');
    r = await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: md.replaceAll('- [ ]', '- [x]') });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.parsed.unchecked, []);

    r = await s.call('POST', '/api/run', { action: 'approve', id: s.job.id });
    t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done');
    assert.equal(s.store.get(s.job.id).stage, 'approved');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: md })).status, 409, 'approved scripts are not edited here');
  } finally {
    await s.close();
  }
});

test('render runs local/render.py with the configured voice and streams its log', async () => {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('  voice 01: 12.9 s\n'));
      child.stderr.emit('data', Buffer.from(' 40%|####      | 4/9\r'));
      child.stdout.emit('data', Buffer.from('Done in 9.3 min\n'));
      child.emit('close', 0, null);
    });
    return child;
  };
  const s = await setup({ spawnImpl, stage: 'approved' });
  try {
    const r = await s.call('POST', '/api/run', { action: 'render', id: s.job.id });
    assert.equal(r.status, 202);
    const t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done');
    const all = [calls[0].cmd, ...calls[0].args];
    assert.ok(all.some((a) => a.endsWith(path.join('local', 'render.py'))));
    assert.ok(all.includes(path.join(s.cfg.paths.output, s.job.id)));
    assert.deepEqual(all.slice(-2), ['--voice', 'Hugh']);
    assert.equal(calls[0].opts.cwd, s.cfg.paths.root);
    assert.ok(t.log.includes('Done in 9.3 min'));
    assert.ok(!t.log.some((l) => l.includes('%|')), 'progress bars are dropped');

    const stream = await s.call('GET', `/api/tasks/${t.id}/stream`);
    assert.match(stream.text, /voice 01: 12\.9 s/);
    assert.match(stream.text, /"type":"end","status":"done"/);
  } finally {
    await s.close();
  }
});

test('render needs an approved script; upload needs confirm', async () => {
  const s = await setup();
  try {
    let r = await s.call('POST', '/api/run', { action: 'render', id: s.job.id });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /approve the script first/);
    r = await s.call('POST', '/api/run', { action: 'upload', id: s.job.id });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /confirm/);
    r = await s.call('POST', '/api/run', { action: 'nope' });
    assert.equal(r.status, 400);
  } finally {
    await s.close();
  }
});

test('job files are served with ranges and cannot escape the job folder', async () => {
  const s = await setup();
  try {
    const local = path.join(s.cfg.paths.output, s.job.id, 'local');
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, 'video.mp4'), Buffer.from('0123456789'));
    fs.writeFileSync(path.join(s.cfg.paths.data, 'secret.txt'), 'x');
    const r = await s.call('GET', `/files/${s.job.id}/local/video.mp4`, null, { Range: 'bytes=2-5' });
    assert.equal(r.status, 206);
    assert.equal(r.text, '2345');
    assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal((await s.call('GET', `/files/${s.job.id}/..%2F..%2Fdata%2Fsecret.txt`)).status, 404);
    assert.equal((await s.call('GET', '/..%2F..%2Fpackage.json')).status, 404);
  } finally {
    await s.close();
  }
});

test('the assistant reads jobs through tools and only proposes actions', async () => {
  const requests = [];
  const replies = [
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_jobs', arguments: {} } }] } },
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'propose_action', arguments: { action: 'approve', id: 'JOB', why: 'All claims look ticked.' } } }] } },
    { message: { role: 'assistant', content: "I've put a button below." } },
  ];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const reply = structuredClone(replies.shift());
    for (const c of reply.message.tool_calls ?? []) if (c.function.arguments.id === 'JOB') c.function.arguments.id = s.job.id;
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  const s = await setup({ fetchImpl });
  try {
    const r = await s.call('POST', '/api/assistant', { messages: [{ role: 'user', content: 'Approve my script' }], focusJob: s.job.id });
    assert.equal(r.status, 200);
    assert.equal(r.json.reply, "I've put a button below.");
    assert.deepEqual(r.json.proposals.map((p) => [p.action, p.id]), [['approve', s.job.id]]);
    assert.equal(s.store.get(s.job.id).stage, 'scripted', 'nothing ran');
    assert.equal(s.app.tasks.items.size, 0);
    assert.equal(requests[0].model, s.cfg.script.ollamaModel);
    assert.ok(requests[0].tools.some((t) => t.function.name === 'propose_action'));
    assert.match(requests[0].messages[0].content, new RegExp(`looking at job ${s.job.id}`));
    const toolMsg = requests[1].messages.find((m) => m.role === 'tool');
    assert.equal(JSON.parse(toolMsg.content)[0].id, s.job.id);
  } finally {
    await s.close();
  }
});
