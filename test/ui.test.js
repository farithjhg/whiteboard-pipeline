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
  const cfg = makeCfg(root, { render: { python: process.execPath, voice: 'Hugh' } });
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
    assert.equal(r.json.config.scriptModel, 'gemma4:31b');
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
    // An approved script can still change, but never past the review gate.
    r = await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: md });
    assert.equal(r.status, 400, 'an unticked claim is refused after approval too');
    assert.match(r.json.error, /not ticked/);
    const ticked = md.replaceAll('- [ ]', '- [x]');
    const script = /## Script\s*\n([\s\S]*?)\n## /.exec(ticked)[1].trim();
    const changed = ticked.replace(script, `${script} One more sentence.`);
    r = await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: changed });
    assert.equal(r.status, 200);
    assert.equal(s.store.get(s.job.id).stage, 'approved', 'it stays approved');
    assert.match(s.store.get(s.job.id).script.script, /One more sentence\.$/);
    assert.match(fs.readFileSync(path.join(s.cfg.paths.output, s.job.id, 'script.md'), 'utf8'), /One more sentence\./);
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
    assert.equal(all[all.indexOf('--voice') + 1], 'Hugh');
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

test('a cloned voice in config becomes render.py --tts clone arguments', async () => {
  const { renderCommand } = await import('../src/ui/server.js');
  const cfg = makeCfg('/ch', { render: { engine: 'local', python: '/py', voice: 'Hugh', clone: { refAudio: 'voice/mi_voz_ref.wav', refText: 'voice/mi_voz_ref.txt', lang: 'es' } } });
  const [cmd, args] = renderCommand(cfg, 'v1');
  const all = [cmd, ...args];
  const i = all.indexOf('--tts');
  assert.deepEqual(all.slice(i, i + 8), ['--tts', 'clone', '--ref-audio', 'voice/mi_voz_ref.wav', '--ref-text', 'voice/mi_voz_ref.txt', '--lang', 'es']);
  assert.ok(!all.includes('--voice'), 'the clone replaces the Phonon voice');
  assert.ok(!all.includes('--tts-engine'), 'no engine set: render.py keeps its default');
  cfg.render.clone = { ...cfg.render.clone, engine: 'voxcpm2', takes: 2 };
  const withEngine = renderCommand(cfg, 'v1')[1];
  const j = withEngine.indexOf('--tts-engine');
  assert.deepEqual(withEngine.slice(j, j + 4), ['--tts-engine', 'voxcpm2', '--tts-takes', '2']);
  cfg.render.clone = { ...cfg.render.clone, seed: 77, style: 'con energía' };
  const kept = renderCommand(cfg, 'v1')[1];
  const k = kept.indexOf('--tts-seed');
  assert.deepEqual(kept.slice(k, k + 4), ['--tts-seed', '77', '--tts-style', 'con energía']);
  assert.ok(!kept.includes('--tts-mode') && !kept.includes('--tts-steps') && !kept.includes('--no-tts-master'), 'defaults are left to render.py');
  cfg.render.clone = { ...cfg.render.clone, mode: 'continue', steps: 24, master: false };
  const tuned = renderCommand(cfg, 'v1')[1];
  const m = tuned.indexOf('--tts-mode');
  assert.deepEqual(tuned.slice(m, m + 5), ['--tts-mode', 'continue', '--tts-steps', '24', '--no-tts-master']);
  cfg.render.look = 'color';
  cfg.render.motifs = ['button accordion: round buttons'];
  const looks = renderCommand(cfg, 'v1')[1];
  const l = looks.indexOf('--look');
  assert.deepEqual(looks.slice(l, l + 4), ['--look', 'color', '--motif', 'button accordion: round buttons']);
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

// A fake TTS Python: voice_prep.py writes the reference and prints its JSON
// line; tts_clone.py reads its job on stdin and writes the test clip.
function fakeVoicePython(calls) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    let stdin = '';
    child.stdin = { end: (s) => (stdin = s) };
    calls.push({ cmd, args, opts, stdin: () => stdin });
    setImmediate(() => {
      const wav = Buffer.alloc(44 + 48000); // 1 s of 24 kHz 16-bit mono
      wav.write('RIFF', 0); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt16LE(16, 34);
      if (args[0].endsWith('voice_prep.py')) {
        fs.writeFileSync(args[2], wav);
        child.stdout.emit('data', Buffer.from('Listening with Whisper...\n{"out": "x", "seconds": 1.0, "text": "Ajá, compadre.", "full_text": "Ajá, compadre. Y otra cosa", "start": 0.1, "end": 1.2}\n'));
      } else {
        const job = JSON.parse(stdin);
        fs.writeFileSync(job.items[0].out, wav);
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ out: job.items[0].out, seconds: 1, cut: 0, note: '', seed: job.seed ?? 4242 })}\n`));
      }
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('voice: an uploaded recording becomes a reference, a test, and the narration voice', async () => {
  const calls = [];
  const s = await setup({ spawnImpl: fakeVoicePython(calls) });
  s.cfg.render.clone = { python: process.execPath, lang: 'es', refAudio: 'voice/old.wav', refText: 'voice/old.txt', engine: 'voxcpm2', takes: 2 };
  s.cfg.paths.configFile = path.join(s.cfg.paths.root, 'wbp.config.json');
  fs.writeFileSync(s.cfg.paths.configFile, JSON.stringify({ niche: { mode: 'untold' }, render: { engine: 'local', clone: s.cfg.render.clone } }));
  const base = `http://127.0.0.1:${s.port}`;
  try {
    let r = await s.call('GET', '/api/voice');
    assert.equal(r.json.lang, 'es');
    assert.equal(r.json.voices.length, 0);
    assert.match(r.json.paragraph, /compadre/);

    const audio = Buffer.alloc(5000, 1);
    let res = await fetch(`${base}/api/voice/recordings?ext=m4a&source=upload&name=Mi%20Voz`, { method: 'POST', headers: { 'Content-Type': 'audio/x-m4a' }, body: audio });
    assert.equal(res.status, 202);
    const up = await res.json();
    assert.equal(up.voice, 'mi-voz');
    let t = await s.waitTask(up.id);
    assert.equal(t.status, 'done', t.error);
    const voiceDir = path.join(s.cfg.paths.root, 'voice');
    assert.equal(fs.readFileSync(path.join(voiceDir, 'originales', 'mi-voz.m4a')).length, 5000);
    assert.deepEqual(calls[0].args.slice(1), [path.join(voiceDir, 'originales', 'mi-voz.m4a'), path.join(voiceDir, 'mi-voz.wav'), '--lang', 'es', '--max-seconds', '25']);
    assert.equal(calls[0].cmd, process.execPath);
    assert.equal(fs.readFileSync(path.join(voiceDir, 'mi-voz.txt'), 'utf8'), 'Ajá, compadre.\n');

    r = await s.call('GET', '/api/voice');
    assert.equal(r.json.voices[0].name, 'mi-voz');
    assert.equal(r.json.voices[0].seconds, 1);
    assert.equal(r.json.voices[0].source, 'upload');
    assert.equal(r.json.voices[0].fullText, 'Ajá, compadre. Y otra cosa');

    r = await s.call('PUT', '/api/voice/mi-voz/text', { text: 'Ajá, compadre!' });
    assert.equal(r.status, 200);

    r = await s.call('POST', '/api/voice/mi-voz/test', { text: 'Una prueba.' });
    assert.equal(r.status, 202);
    t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done', t.error);
    const job = JSON.parse(calls[1].stdin());
    assert.equal(job.ref_text, 'Ajá, compadre!');
    assert.equal(job.ref_audio, path.join(voiceDir, 'mi-voz.wav'));
    assert.equal(job.items[0].text, 'Una prueba.');
    assert.equal(job.engine, 'voxcpm2');
    assert.equal(job.takes, 2);
    r = await s.call('GET', '/api/voice');
    assert.match(r.json.voices[0].test.url, /^\/voice-files\/pruebas\/mi-voz\.wav/);
    const clip = await s.call('GET', '/voice-files/pruebas/mi-voz.wav');
    assert.equal(clip.status, 200);

    r = await s.call('POST', '/api/voice/mi-voz/use', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.active, 'mi-voz');
    const saved = JSON.parse(fs.readFileSync(s.cfg.paths.configFile, 'utf8'));
    assert.deepEqual(saved.niche, { mode: 'untold' }, 'other settings are kept');
    assert.equal(saved.render.engine, 'local');
    assert.deepEqual(saved.render.clone, { python: process.execPath, lang: 'es', refAudio: 'voice/mi-voz.wav', refText: 'voice/mi-voz.txt', engine: 'voxcpm2', takes: 2 }, 'engine and takes are kept');
    assert.match((await s.call('GET', '/api/state')).json.config.voice, /mi-voz\.wav/);
  } finally {
    await s.close();
  }
});

test('voice: refuses non-audio posts, other sites, bad names and paths out of voice/', async () => {
  const s = await setup({ spawnImpl: fakeVoicePython([]) });
  s.cfg.render.clone = { python: process.execPath, lang: 'es', refAudio: 'voice/a.wav', refText: 'voice/a.txt' };
  const base = `http://127.0.0.1:${s.port}`;
  try {
    let res = await fetch(`${base}/api/voice/recordings`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x'.repeat(5000) });
    assert.equal(res.status, 415);
    res = await fetch(`${base}/api/voice/recordings`, { method: 'POST', headers: { 'Content-Type': 'audio/webm', Origin: 'https://evil.example' }, body: Buffer.alloc(5000) });
    assert.equal(res.status, 403);
    res = await fetch(`${base}/api/voice/recordings`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: Buffer.alloc(10) });
    assert.equal(res.status, 400);
    assert.equal((await s.call('POST', '/api/voice/..%2Fx/use', {})).status, 404);
    assert.equal((await s.call('POST', '/api/voice/nobody/test', {})).status, 404);
    fs.writeFileSync(path.join(s.cfg.paths.root, 'secret.wav'), 'x');
    assert.equal((await s.call('GET', '/voice-files/..%2Fsecret.wav')).status, 404);
    assert.equal((await s.call('GET', '/voice-files/..%2Fwbp.config.json')).status, 404);
  } finally {
    await s.close();
  }
});

test('the opening quote can be written after approval, and is checked', async () => {
  const s = await setup({ stage: 'approved' });
  try {
    const file = path.join(s.cfg.paths.output, s.job.id, 'script.md');
    const before = fs.readFileSync(file, 'utf8');
    let r = await s.call('PUT', `/api/jobs/${s.job.id}/opening`, { song: 'Una hoja en blanco', composer: '', verse: ['una línea'] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Composer/);
    r = await s.call('PUT', `/api/jobs/${s.job.id}/opening`, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['a', 'b', 'c'] });
    assert.match(r.json.error, /3 lines/);
    r = await s.call('PUT', `/api/jobs/${s.job.id}/opening`, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['  primera   línea ', '', 'segunda línea'] });
    assert.equal(r.status, 200, r.json?.error);
    assert.deepEqual(r.json.parsed.opening, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['primera línea', 'segunda línea'] });
    assert.deepEqual(s.store.get(s.job.id).script.opening.verse, ['primera línea', 'segunda línea']);
    const after = fs.readFileSync(file, 'utf8');
    assert.equal(after.replace(/## Opening[^]*?(?=## Script)/, ''), before, 'the rest of script.md is untouched');
    s.store.update(s.job.id, { stage: 'rendered' });
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/opening`, { song: 'x', composer: 'y', verse: [] })).status, 409);
  } finally {
    await s.close();
  }
});

test('the opening can be heard in the cloned voice before rendering', async () => {
  const calls = [];
  const s = await setup({ stage: 'approved', spawnImpl: fakeVoicePython(calls) });
  const voiceDir = path.join(s.cfg.paths.root, 'voice');
  fs.mkdirSync(voiceDir, { recursive: true });
  fs.writeFileSync(path.join(voiceDir, 'v.wav'), 'RIFF');
  fs.writeFileSync(path.join(voiceDir, 'v.txt'), 'Ajá, compadre.\n');
  s.cfg.render.clone = { python: process.execPath, lang: 'es', refAudio: 'voice/v.wav', refText: 'voice/v.txt', engine: 'voxcpm2', takes: 2 };
  try {
    let r = await s.call('POST', `/api/jobs/${s.job.id}/opening/preview`, {});
    assert.equal(r.status, 400);
    assert.match(r.json.error, /no lines/);
    await s.call('PUT', `/api/jobs/${s.job.id}/opening`, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['primera línea', 'segunda línea'] });
    r = await s.call('POST', `/api/jobs/${s.job.id}/opening/preview`, {});
    assert.equal(r.status, 202, r.json?.error);
    const t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done', t.error);
    const job = JSON.parse(calls[0].stdin());
    assert.equal(job.items[0].text, 'primera línea, segunda línea. Una hoja en blanco, de Wilfran Castillo.');
    assert.equal(job.engine, 'voxcpm2');
    assert.equal(job.ref_text, 'Ajá, compadre.');
    assert.equal(job.seed, null);
    assert.equal((await s.call('GET', r.json.url)).status, 200);
    fs.writeFileSync(path.join(voiceDir, 'v.json'), JSON.stringify({ testSeed: 77 }));
    r = await s.call('POST', `/api/jobs/${s.job.id}/opening/preview`, {});
    await s.waitTask(r.json.id);
    assert.equal(JSON.parse(calls.at(-1).stdin()).seed, 77, 'the take heard last on the Voice page');
  } finally {
    await s.close();
  }
});

// ffmpeg stand-in: writes its output file (the last argument).
function fakeFfmpeg(calls) {
  return (cmd, args) => {
    calls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      fs.writeFileSync(args.at(-1), 'converted');
      child.emit('close', 0);
    });
    return child;
  };
}

test('your own files: opening recording, music and a scene image, and taking them back', async () => {
  const calls = [];
  const s = await setup({ stage: 'approved', spawnImpl: fakeFfmpeg(calls) });
  const base = `http://127.0.0.1:${s.port}`;
  const local = path.join(s.cfg.paths.output, s.job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  const scenes = { title: 't', scenes: [{ n: 1, narration: 'Verso.', drawing: 'accordion', opening: { song: 'A', composer: 'B' }, check: null }, { n: 2, narration: 'Hola.', drawing: 'x', check: { passed: false } }] };
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify(scenes));
  fs.writeFileSync(path.join(local, 'scene_01.wav'), 'tts');
  const up = (q, type, size = 2000) => fetch(`${base}/api/jobs/${s.job.id}/media?${q}`, { method: 'POST', headers: { 'Content-Type': type }, body: Buffer.alloc(size, 1) });
  try {
    let res = await up('kind=opening-voice&ext=m4a', 'audio/x-m4a');
    assert.equal(res.status, 200);
    let d = await res.json();
    assert.equal(d.media.openingVoice, 'local/opening_voice.wav');
    assert.ok(!fs.existsSync(path.join(local, 'scene_01.wav')), 'the cloned opening is dropped so the render uses yours');
    assert.ok(fs.existsSync(path.join(local, 'uploads', 'opening-voice.m4a')));
    assert.ok(calls[0].args.includes('-ar') && calls[0].args.at(-1).endsWith('opening_voice.wav'));

    res = await up('kind=music&ext=mp3', 'audio/mpeg');
    d = await res.json();
    assert.equal(d.media.music, 'local/music.m4a');
    assert.equal((await s.call('GET', `/files/${s.job.id}/local/music.m4a`)).headers.get('content-type'), 'audio/mp4');

    res = await up('kind=scene-image&n=2&ext=jpg', 'image/jpeg');
    d = await res.json();
    assert.deepEqual(d.local.scenes[1].check, { passed: true, source: 'upload', attempts: 0 });
    assert.ok(fs.existsSync(path.join(local, 'scene_02.png')));

    assert.equal((await up('kind=scene-image&n=9&ext=jpg', 'image/jpeg')).status, 400, 'no such scene');
    assert.equal((await up('kind=music&ext=mp3', 'image/png')).status, 415, 'music must be audio');
    assert.equal((await up('kind=evil', 'audio/mpeg')).status, 400);
    assert.equal((await up('kind=music&ext=mp3', 'audio/mpeg', 10)).status, 400, 'empty file');
    res = await fetch(`${base}/api/jobs/${s.job.id}/media?kind=music&ext=mp3`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg', Origin: 'https://evil.example' }, body: Buffer.alloc(2000) });
    assert.equal(res.status, 403);

    d = (await s.call('DELETE', `/api/jobs/${s.job.id}/media?kind=scene-image&n=2`)).json;
    assert.equal(d.local.scenes[1].check, null);
    assert.ok(!fs.existsSync(path.join(local, 'scene_02.png')));
    d = (await s.call('DELETE', `/api/jobs/${s.job.id}/media?kind=music`)).json;
    assert.equal(d.media.music, null);
    d = (await s.call('DELETE', `/api/jobs/${s.job.id}/media?kind=opening-voice`)).json;
    assert.equal(d.media.openingVoice, null);

    s.store.update(s.job.id, { stage: 'rendered' });
    assert.equal((await up('kind=music&ext=mp3', 'audio/mpeg')).status, 409, 'not after the video is chosen');
  } finally {
    await s.close();
  }
});

test('clip music: cut a piece of an uploaded source for the whole video or one scene', async () => {
  const calls = [];
  const s = await setup({ stage: 'approved', spawnImpl: fakeFfmpeg(calls) });
  const base = `http://127.0.0.1:${s.port}`;
  const local = path.join(s.cfg.paths.output, s.job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify({ title: 't', scenes: [{ n: 1, narration: 'Uno.', drawing: 'a', check: null }, { n: 2, narration: 'Dos.', drawing: 'b', check: null }] }));
  try {
    let res = await fetch(`${base}/api/jobs/${s.job.id}/media?kind=clip-source&ext=mp3&name=Acordeón%20suave`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: Buffer.alloc(3000, 1) });
    assert.equal(res.status, 200);
    let d = await res.json();
    assert.equal(d.media.sources.length, 1);
    const src = d.media.sources[0];
    assert.equal(src.name, 'Acordeón suave');
    assert.match(src.id, /^source-\d+$/);

    let r = await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: src.id, start: 12, end: 20, target: 'scene', n: 2, volume: 0.7 });
    assert.equal(r.status, 200, r.json?.error);
    const clip = r.json.local.scenes[1].clip;
    assert.deepEqual({ ...clip, file: undefined }, { file: undefined, source: src.id, start: 12, end: 20, volume: 0.7 });
    assert.ok(fs.existsSync(path.join(local, clip.file)));
    const cut = calls.at(-1).args;
    assert.deepEqual(cut.slice(4, 8), ['-ss', '12.00', '-t', '8.00']);

    r = await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: src.id, start: 0, end: 30, target: 'music' });
    assert.equal(r.json.media.music, 'local/music.m4a');

    assert.equal((await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: src.id, start: 5, end: 4, target: 'music' })).status, 400);
    assert.equal((await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: '../../etc', start: 0, end: 4, target: 'music' })).status, 400);
    assert.equal((await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: src.id, start: 0, end: 4, target: 'scene', n: 9 })).status, 400);
    assert.equal((await s.call('POST', `/api/jobs/${s.job.id}/clips`, { source: src.id, start: 0, end: 4, target: 'x' })).status, 400);

    r = await s.call('DELETE', `/api/jobs/${s.job.id}/clips?n=2`);
    assert.equal(r.json.local.scenes[1].clip, null);
    assert.ok(!fs.existsSync(path.join(local, clip.file)));
  } finally {
    await s.close();
  }
});

test('voice: keep the seed of a test take, a delivery hint, and how to say names', async () => {
  const calls = [];
  const s = await setup({ spawnImpl: fakeVoicePython(calls) });
  s.cfg.paths.configFile = path.join(s.cfg.paths.root, 'wbp.config.json');
  fs.writeFileSync(s.cfg.paths.configFile, JSON.stringify({ niche: { mode: 'untold' } }));
  const voiceDir = path.join(s.cfg.paths.root, 'voice');
  fs.mkdirSync(voiceDir, { recursive: true });
  const wav = Buffer.alloc(44 + 48000); wav.write('RIFF', 0); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt16LE(16, 34);
  fs.writeFileSync(path.join(voiceDir, 'mia.wav'), wav);
  fs.writeFileSync(path.join(voiceDir, 'mia.txt'), 'Ajá.\n');
  s.cfg.render.clone = { python: process.execPath, lang: 'es', refAudio: 'voice/mia.wav', refText: 'voice/mia.txt', engine: 'voxcpm2' };
  try {
    // a test with no kept seed: the helper draws one and reports it
    let r = await s.call('POST', '/api/voice/mia/test', { text: 'Hola', style: 'con energía' });
    assert.equal((await s.waitTask(r.json.id)).status, 'done');
    let job = JSON.parse(calls.at(-1).stdin());
    assert.equal(job.seed, null);
    assert.equal(job.style, 'con energía');
    let v = (await s.call('GET', '/api/voice')).json;
    assert.equal(v.voices[0].test.seed, 4242);
    assert.equal(v.voices[0].test.style, 'con energía');

    // other words, the same take: only "Try a new seed" changes the voice
    r = await s.call('POST', '/api/voice/mia/test', { text: 'Hola, compadre.' });
    await s.waitTask(r.json.id);
    assert.equal(JSON.parse(calls.at(-1).stdin()).seed, 4242, 'a changed text stays on the take heard last');

    // keep it, and the hint
    v = (await s.call('PUT', '/api/voice/settings', { seed: 4242, style: '  con energía  ' })).json;
    assert.equal(v.seed, 4242);
    assert.equal(v.style, 'con energía');
    const saved = JSON.parse(fs.readFileSync(s.cfg.paths.configFile, 'utf8'));
    assert.equal(saved.render.clone.seed, 4242);
    assert.equal(saved.niche.mode, 'untold', 'other settings stay');

    r = await s.call('POST', '/api/voice/mia/test', { text: 'Hola' });
    await s.waitTask(r.json.id);
    assert.equal(JSON.parse(calls.at(-1).stdin()).seed, 4242, 'tests use the kept seed');
    r = await s.call('POST', '/api/voice/mia/test', { text: 'Hola', newSeed: true });
    await s.waitTask(r.json.id);
    assert.equal(JSON.parse(calls.at(-1).stdin()).seed, null, '"Try a new seed" draws one');

    assert.equal((await s.call('PUT', '/api/voice/settings', { seed: 1.5 })).status, 400);
    v = (await s.call('PUT', '/api/voice/settings', { seed: null, style: '' })).json;
    assert.equal(v.seed, null);
    assert.equal(v.style, null);

    assert.equal(v.master, true, 'clips are polished by default');
    v = (await s.call('PUT', '/api/voice/settings', { master: false })).json;
    assert.equal(v.master, false);
    assert.equal(JSON.parse(fs.readFileSync(s.cfg.paths.configFile, 'utf8')).render.clone.master, false);
    r = await s.call('POST', '/api/voice/mia/test', { text: 'Hola' });
    await s.waitTask(r.json.id);
    const tested = JSON.parse(calls.at(-1).stdin());
    assert.deepEqual([tested.master, tested.mode, tested.steps], [false, 'hifi', null], 'a test is told what the render will do');
    assert.equal((await s.call('PUT', '/api/voice/settings', { master: 'no' })).status, 400);
    v = (await s.call('PUT', '/api/voice/settings', { master: true })).json;
    assert.equal(v.master, true);
    assert.ok(!('master' in JSON.parse(fs.readFileSync(s.cfg.paths.configFile, 'utf8')).render.clone), 'the default is not written');

    v = (await s.call('PUT', '/api/voice/pronunciations', { words: [{ word: 'Wilfran', say: 'Uílfran' }, { word: '', say: 'x' }] })).json;
    assert.deepEqual(v.pronunciations, { Wilfran: 'Uílfran' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(voiceDir, 'pronunciation.json'), 'utf8')), { Wilfran: 'Uílfran' });
  } finally {
    await s.close();
  }
});

test('characters: edit how one looks, and only their scenes are drawn again', async () => {
  const s = await setup({ stage: 'approved' });
  const local = path.join(s.cfg.paths.output, s.job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify({ title: 't', cast: [{ name: 'the composer', look: 'thin, yellow shirt' }, { name: 'the singer', look: 'red dress' }],
    scenes: [{ n: 1, narration: 'Uno.', drawing: 'a', cast: ['the composer'], check: { passed: true } }, { n: 2, narration: 'Dos.', drawing: 'b', cast: ['the singer'], check: { passed: true } }] }));
  for (const n of [1, 2]) fs.writeFileSync(path.join(local, `scene_0${n}.png`), 'png');
  try {
    let r = await s.call('GET', `/api/jobs/${s.job.id}`);
    assert.equal(r.json.local.cast.length, 2);
    assert.deepEqual(r.json.local.scenes[0].cast, ['the composer']);
    r = await s.call('PUT', `/api/jobs/${s.job.id}/cast`, { cast: [{ name: 'the composer', look: 'thin, yellow shirt, a frayed vueltiao' }, { name: 'the singer', look: 'red dress' }] });
    assert.equal(r.status, 200, r.json?.error);
    assert.equal(r.json.redrawn, 1);
    assert.ok(!fs.existsSync(path.join(local, 'scene_01.png')), 'the composer\'s scene is redrawn');
    assert.ok(fs.existsSync(path.join(local, 'scene_02.png')), 'the singer\'s is kept');
    assert.equal(r.json.local.cast[0].look, 'thin, yellow shirt, a frayed vueltiao');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/cast`, { cast: 'x' })).status, 400);
  } finally {
    await s.close();
  }
});

test('a scene\'s prompt: seen on the page, written by the person, its old picture set aside', async () => {
  const s = await setup({ stage: 'approved' });
  const local = path.join(s.cfg.paths.output, s.job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify({ title: 't', cast: [],
    scenes: [{ n: 1, narration: 'Uno.', drawing: 'a bride', check: { passed: false } }, { n: 2, narration: 'Dos.', drawing: 'b', check: { source: 'upload', passed: true } }] }));
  for (const n of [1, 2]) fs.writeFileSync(path.join(local, `scene_0${n}.png`), 'png');
  fs.writeFileSync(path.join(local, 'video.mp4'), 'old video');
  try {
    let r = await s.call('GET', `/api/jobs/${s.job.id}`);
    assert.equal(r.json.local.scenes[0].drawing, 'a bride');
    r = await s.call('PUT', `/api/jobs/${s.job.id}/scenes/1/drawing`, { drawing: '  a young woman in a red   dress waves goodbye ' });
    assert.equal(r.status, 200, r.json?.error);
    assert.equal(r.json.redraw, true);
    assert.ok(!fs.existsSync(path.join(local, 'scene_01.png')) && fs.existsSync(path.join(local, 'scene_01.before.png')), 'the old picture is set aside');
    const sc = JSON.parse(fs.readFileSync(path.join(local, 'scenes.json'), 'utf8')).scenes[0];
    assert.equal(sc.drawing, 'a young woman in a red dress waves goodbye');
    assert.equal(sc.hand, true);
    assert.equal(sc.check, null);
    assert.deepEqual(sc.rewrites, [{ from: 'a bride', note: 'written by the person' }]);
    assert.equal(r.json.local.scenes[0].hand, true);
    assert.ok(!fs.existsSync(path.join(local, 'video.mp4')), 'the video with the old drawing cannot be attached');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/scenes/1/drawing`, { drawing: 'a young woman in a red dress waves goodbye' })).json.redraw, false, 'the same words change nothing');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/scenes/1/drawing`, { drawing: ' ' })).status, 400);
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/scenes/2/drawing`, { drawing: 'x' })).status, 409, 'an uploaded image is the person\'s own');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/scenes/9/drawing`, { drawing: 'x' })).status, 404);
  } finally {
    await s.close();
  }
});

test('a scene\'s drawing: accept it as it is, or use another of its tries', async () => {
  const s = await setup({ stage: 'approved' });
  const local = path.join(s.cfg.paths.output, s.job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify({ title: 't', cast: [], scenes: [
    { n: 1, narration: 'Uno.', drawing: 'new words', fixes: ['smaller'], check: { passed: false, seed: 12 }, tries: [
      { file: 'scene_01.try11.png', seed: 11, drawing: 'old words', why: 'a hat', passed: false },
      { file: 'scene_01.try12.png', seed: 12, drawing: 'new words', why: 'a dog', passed: false },
      { file: 'scene_01.try13.png', seed: 13, drawing: 'gone', why: '', passed: false }] },
    { n: 2, narration: 'Dos.', drawing: 'b', check: { source: 'upload', passed: true } }] }));
  fs.writeFileSync(path.join(local, 'scene_01.png'), 'twelve');
  fs.writeFileSync(path.join(local, 'scene_01.try11.png'), 'eleven');
  fs.writeFileSync(path.join(local, 'scene_01.try12.png'), 'twelve');
  fs.writeFileSync(path.join(local, 'video.mp4'), 'video');
  const url = `/api/jobs/${s.job.id}/scenes/1/pick`;
  try {
    let sc = (await s.call('GET', `/api/jobs/${s.job.id}`)).json.local.scenes[0];
    assert.deepEqual(sc.tries.map((t) => [t.file, t.current]), [['scene_01.try11.png', false], ['scene_01.try12.png', true]], 'only tries still on disk');
    assert.deepEqual(sc.fixes, ['smaller'], 'what the agents added is shown');

    let r = await s.call('PUT', url, {});
    assert.equal(r.status, 200, r.json?.error);
    assert.deepEqual([r.json.local.scenes[0].check.passed, r.json.local.scenes[0].check.source], [true, 'person']);
    assert.ok(fs.existsSync(path.join(local, 'video.mp4')), 'the same picture: the video still holds');

    r = await s.call('PUT', url, { file: 'scene_01.try11.png' });
    assert.equal(r.status, 200, r.json?.error);
    assert.equal(fs.readFileSync(path.join(local, 'scene_01.png'), 'utf8'), 'eleven');
    assert.equal(r.json.local.scenes[0].drawing, 'old words', 'its own description comes with it');
    assert.ok(!fs.existsSync(path.join(local, 'video.mp4')), 'the video shows the other picture');

    for (const file of ['../../../secret.png', 'scenes.json', 'scene_01.try13.png']) assert.equal((await s.call('PUT', url, { file })).status, 404, file);
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/scenes/2/pick`, {})).status, 409);
  } finally {
    await s.close();
  }
});

test('story format: the brief action, its page data and saving brief.md', async () => {
  const brief = {
    subject: 'Una canción', summary: 's', open_questions: [],
    facts: [{ text: 'Un hecho', confidence: 'high', disputed: false }, { text: 'Otro hecho', confidence: 'low', disputed: false }],
  };
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ model: 'gemma4:31b', message: { content: JSON.stringify(brief) }, done_reason: 'stop' }) });
  const s = await setup({ fetchImpl, stage: 'idea' });
  s.cfg.script.format = 'story';
  try {
    const state = await s.call('GET', '/api/state');
    assert.equal(state.json.config.format, 'story');
    assert.ok(state.json.actions.brief);

    const r = await s.call('POST', '/api/run', { action: 'brief', id: s.job.id });
    assert.equal(r.status, 202);
    const t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done', t.error);
    assert.equal(s.store.get(s.job.id).stage, 'briefed');
    assert.equal((await s.call('GET', '/api/state')).json.jobs[0].facts, 2);

    let d = (await s.call('GET', `/api/jobs/${s.job.id}`)).json;
    assert.match(d.briefMd, /- \[ \] F1 · Un hecho/);
    assert.equal(d.brief.facts.length, 2);
    assert.match(d.briefProblems[0], /2 fact\(s\) not ticked/);

    const ticked = d.briefMd.replaceAll('- [ ]', '- [x]');
    const put = await s.call('PUT', `/api/jobs/${s.job.id}/brief`, { markdown: ticked });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.briefProblems, []);
    assert.equal(fs.readFileSync(path.join(s.cfg.paths.output, s.job.id, 'brief.md'), 'utf8'), ticked);
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/brief`, { markdown: '# no facts section' })).status, 400);
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/script`, { markdown: ticked })).status, 409, 'a brief is not a script');
  } finally {
    await s.close();
  }
});

test('render: setting and "New characters and drawings" reach render.py', async () => {
  const { renderCommand } = await import('../src/ui/server.js');
  const cfg = makeCfg('/ch', { render: { engine: 'local', python: '/py', look: 'color', setting: 'the Colombian Caribbean coast' } });
  const args = renderCommand(cfg, 'v1', { redraw: true })[1];
  const i = args.indexOf('--setting');
  assert.equal(args[i + 1], 'the Colombian Caribbean coast');
  assert.ok(args.includes('--redraw-prompts'));
  assert.ok(!renderCommand(cfg, 'v1')[1].includes('--redraw-prompts'));
  cfg.render.sceneWords = 15;
  const sw = renderCommand(cfg, 'v1')[1];
  assert.equal(sw[sw.indexOf('--scene-words') + 1], '15');
});

test('improve: one scene and the person\'s note reach render.py', async () => {
  const { renderCommand } = await import('../src/ui/server.js');
  const cfg = makeCfg('/ch', { render: { engine: 'local', python: '/py' } });
  const args = renderCommand(cfg, 'v1', { improve: 3, note: 'the arrow points up the hill' })[1];
  assert.equal(args[args.indexOf('--improve') + 1], '3');
  assert.equal(args[args.indexOf('--note') + 1], 'the arrow points up the hill');
  assert.ok(!renderCommand(cfg, 'v1', { improve: 3 })[1].includes('--note'), 'no note, no flag');
  assert.ok(!renderCommand(cfg, 'v1')[1].includes('--improve'));
  const s = await setup();
  try {
    const r = await s.call('POST', '/api/run', { action: 'render', id: s.job.id, improve: 'all' });
    assert.equal(r.status, 400, 'improve takes a scene number');
  } finally {
    await s.close();
  }
});

test('sources: paste one, list it, write the brief again from it, remove it', async () => {
  const brief = { subject: 'S', summary: 's', open_questions: [], facts: [{ text: 'Un hecho', confidence: 'high', disputed: false, source: 'S1' }] };
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: 'gemma4:31b', message: { content: JSON.stringify(brief) }, done_reason: 'stop' }) };
  };
  const s = await setup({ fetchImpl, stage: 'idea' });
  s.cfg.script.format = 'story';
  const text = 'Un pasaje inventado para la prueba, lo bastante largo para contar como fuente.';
  try {
    let r = await s.call('POST', `/api/jobs/${s.job.id}/sources`, { label: 'Entrevista inventada', url: 'https://example.org/x', text });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.sources.map((x) => [x.id, x.label, x.chars]), [['S1', 'Entrevista inventada', text.length]]);
    assert.equal((await s.call('POST', `/api/jobs/${s.job.id}/sources`, { label: 'x', text: 'corto' })).status, 400);

    let t = await s.waitTask((await s.call('POST', '/api/run', { action: 'brief', id: s.job.id })).json.id);
    assert.equal(t.status, 'done', t.error);
    assert.match(bodies[0].messages.at(-1).content, /\[S1\] Entrevista inventada/);
    assert.match((await s.call('GET', `/api/jobs/${s.job.id}`)).json.briefMd, /source: S1 · Entrevista inventada/);

    t = await s.waitTask((await s.call('POST', '/api/run', { action: 'brief', id: s.job.id })).json.id);
    assert.equal(t.status, 'failed', 'a second brief needs rebrief');
    t = await s.waitTask((await s.call('POST', '/api/run', { action: 'rebrief', id: s.job.id })).json.id);
    assert.equal(t.status, 'done', t.error);
    assert.ok(fs.existsSync(path.join(s.cfg.paths.output, s.job.id, 'brief.prev.md')));

    r = await s.call('DELETE', `/api/jobs/${s.job.id}/sources/S1`);
    assert.deepEqual(r.json.sources, []);
    assert.equal((await s.call('DELETE', `/api/jobs/${s.job.id}/sources/S1`)).status, 400);
  } finally {
    await s.close();
  }
});

test('sound: plan the cue sheet, edit it by ear, listen to library tracks, give uploads a licence', async () => {
  const plan = { bed: 'music/fondo.m4a', opening_bed: true, beats: [{ beat: 1, bed: true, cue: 'music/motivo.m4a', at: 'after' }, { beat: 2, bed: false, cue: 'none', at: 'under' }] };
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ model: 'gemma4:31b', message: { content: JSON.stringify(plan) }, done_reason: 'stop' }) });
  const calls = [];
  const s = await setup({ fetchImpl, stage: 'approved', spawnImpl: fakeFfmpeg(calls) });
  const beats = [
    { kind: 'hook', facts: [], picture: 'p', sound: 'one accordion phrase', narration: 'Una noche.' },
    { kind: 'close', facts: [], picture: 'q', sound: 'silence', narration: 'Al final.' },
  ];
  const job = s.store.update(s.job.id, { script: scriptJson({ script: 'Una noche. Al final.', beats }) });
  fs.writeFileSync(path.join(s.cfg.paths.output, job.id, 'script.md'), toMarkdown(job));
  fs.mkdirSync(path.join(s.cfg.paths.root, 'music'), { recursive: true });
  for (const f of ['fondo.m4a', 'motivo.m4a', 'otra.m4a']) fs.writeFileSync(path.join(s.cfg.paths.root, 'music', f), 'audio');
  fs.writeFileSync(s.cfg.paths.library, JSON.stringify({ tracks: [
    { file: 'music/fondo.m4a', role: 'bed', licence: 'own recording', source: 'me' },
    { file: 'music/motivo.m4a', role: 'motif', licence: 'own recording', source: 'me' },
    { file: 'music/otra.m4a', role: 'bed', source: 'found it' },
  ] }));
  const base = `http://127.0.0.1:${s.port}`;
  try {
    let d = (await s.call('GET', `/api/jobs/${job.id}`)).json;
    assert.equal(d.sound.sheet, null);
    assert.deepEqual(d.sound.tracks.map((t) => [t.file, t.usable]), [['music/fondo.m4a', true], ['music/motivo.m4a', true], ['music/otra.m4a', false]]);

    const r = await s.call('POST', '/api/run', { action: 'sound', id: job.id });
    const t = await s.waitTask(r.json.id);
    assert.equal(t.status, 'done', t.error);
    assert.ok(t.log.some((l) => /beat 2 · close \(no bed\)/.test(l)));
    d = (await s.call('GET', `/api/jobs/${job.id}`)).json;
    assert.equal(d.sound.sheet.beats[0].cue.at, 'after');
    assert.deepEqual(d.sound.problems, []);

    let put = await s.call('PUT', `/api/jobs/${job.id}/sound`, { bed: { track: 'music/fondo.m4a', volume: 0.3 }, opening: { bed: false }, beats: [{ beat: 1, bed: false, cue: null }, { beat: 2, bed: true, cue: { track: 'music/motivo.m4a', at: 'under', volume: 0.4 } }] });
    assert.equal(put.status, 200, put.json?.error);
    const saved = JSON.parse(fs.readFileSync(path.join(s.cfg.paths.output, job.id, 'sound.json'), 'utf8'));
    assert.deepEqual(saved.beats.map((b) => [b.beat, b.kind, b.bed, b.cue?.volume ?? null]), [[1, 'hook', false, null], [2, 'close', true, 0.4]]);
    assert.equal(saved.planned.by, 'gemma4:31b', 'who planned it is kept');
    put = await s.call('PUT', `/api/jobs/${job.id}/sound`, { bed: { track: 'music/otra.m4a' }, beats: [] });
    assert.equal(put.status, 400);
    assert.match(put.json.error, /otra\.m4a: no licence/);

    assert.equal((await s.call('GET', '/music/music/motivo.m4a')).status, 200);
    assert.equal((await s.call('GET', '/music/wbp.config.json')).status, 404, 'only library tracks are served');
    assert.equal((await s.call('GET', '/music/..%2F..%2Fetc%2Fpasswd')).status, 404);

    // Music uploaded with a licence; a clip for the bed inherits its source's.
    const up = (q) => fetch(`${base}/api/jobs/${job.id}/media?${q}`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: Buffer.alloc(2000, 1) });
    d = await (await up('kind=music&ext=mp3&licence=YouTube%20Audio%20Library&source=studio&credit=Tema%20%E2%80%94%20Artista')).json();
    assert.deepEqual(d.rights['music.m4a'], { licence: 'YouTube Audio Library', source: 'studio', credit: 'Tema — Artista' });
    assert.ok(d.sound.tracks.find((x) => x.file === 'local/music.m4a').usable);
    d = await (await up('kind=music&ext=mp3')).json();
    assert.equal(d.rights['music.m4a'], undefined, 'a new file without a licence has none');
    d = await (await up('kind=clip-source&ext=mp3&name=x')).json();
    const src = d.media.sources[0].id;
    assert.equal((await s.call('PUT', `/api/jobs/${job.id}/rights`, { file: `uploads/${src}.m4a`, licence: '', source: 'x' })).status, 400);
    assert.equal((await s.call('PUT', `/api/jobs/${job.id}/rights`, { file: '../../x', licence: 'mine', source: 'x' })).status, 400);
    d = (await s.call('PUT', `/api/jobs/${job.id}/rights`, { file: `uploads/${src}.m4a`, licence: 'bought', source: 'receipt 7' })).json;
    assert.equal(d.rights[`uploads/${src}.m4a`].licence, 'bought');
    d = (await s.call('POST', `/api/jobs/${job.id}/clips`, { source: src, start: 0, end: 10, target: 'music' })).json;
    assert.equal(d.rights['music.m4a'].licence, 'bought');
    d = (await s.call('DELETE', `/api/jobs/${job.id}/media?kind=music`)).json;
    assert.equal(d.rights['music.m4a'], undefined);

    s.store.update(job.id, { stage: 'rendered' });
    fs.writeFileSync(path.join(s.cfg.paths.output, job.id, 'local', 'sounds.json'), JSON.stringify({ sounds: [{ file: 'music/otra.m4a', where: 'library', use: 'bed' }] }));
    d = (await s.call('GET', `/api/jobs/${job.id}`)).json;
    assert.deepEqual(d.rightsProblems, ['music/otra.m4a (bed) has no licence']);
    assert.equal((await s.call('PUT', `/api/jobs/${job.id}/sound`, { bed: null, beats: [] })).status, 409);
    const u = await s.call('POST', '/api/run', { action: 'unattach', id: job.id });
    assert.equal((await s.waitTask(u.json.id)).status, 'done');
    assert.equal(s.store.get(job.id).stage, 'approved', 'back to approved to change the music');
    assert.equal((await s.call('PUT', `/api/jobs/${job.id}/sound`, { bed: { track: 'music/fondo.m4a' }, beats: [] })).status, 200);
  } finally {
    await s.close();
  }
});

test('the models panel: a render\'s steps, Node\'s own model calls, and what Ollama holds in memory', async () => {
  const step = (ev) => `@@agent ${JSON.stringify(ev)}\n`;
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.env = opts.env;
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(step({ id: '9-1', agent: 'art director', model: 'gemma4:31b', what: 'scene 4', status: 'start' })));
      child.stdout.emit('data', Buffer.from(`Improving scene 04...\n${step({ id: '9-1', status: 'done', ms: 8100 })}`));
      child.emit('close', 0, null);
    });
    spawned.push(child);
    return child;
  };
  const spawned = [];
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/ps')) return new Response(JSON.stringify({ models: [{ name: 'gemma4:31b', size_vram: 21_400_000_000, expires_at: '2026-12-21T10:05:00Z' }] }));
    return new Response(JSON.stringify({ message: { content: '{"spelling":[],"names":[]}' } }));
  };
  const s = await setup({ spawnImpl, fetchImpl, stage: 'approved' });
  try {
    const r = await s.call('POST', '/api/run', { action: 'render', id: s.job.id });
    const t = await s.waitTask(r.json.id);
    assert.equal(spawned[0].env.WBP_ACTIVITY, '1', 'render.py is asked for its steps');
    assert.deepEqual(t.log.filter((l) => !l.startsWith('$')), ['Improving scene 04...'], 'the steps stay out of the log');
    const a = await s.call('GET', '/api/activity');
    const [st] = a.json.steps;
    assert.deepEqual([st.agent, st.model, st.what, st.status, st.ms, st.jobId, st.taskId], ['art director', 'gemma4:31b', 'scene 4', 'done', 8100, s.job.id, t.id]);
    assert.deepEqual(a.json.loaded, [{ name: 'gemma4:31b', gb: 21.4, until: '2026-12-21T10:05:00Z' }]);
  } finally {
    await s.close();
  }
});

test('the director runs as one task, and only on an approved script', async () => {
  const s = await setup({ stage: 'scripted' });
  try {
    const r = await s.call('POST', '/api/run', { action: 'produce', id: s.job.id });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /approve the script first/);
  } finally {
    await s.close();
  }
});
