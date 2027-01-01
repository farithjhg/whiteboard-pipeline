// Choosing who narrates a video: the channel's voice, your cloned one, or a
// system voice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/ui/server.js';
import { Store } from '../src/store.js';
import { toMarkdown } from '../src/review.js';
import { renderCommand, voiceLabel } from '../src/renderer.js';
import { tmpDir, makeCfg, scriptJson } from './helpers.js';

const SOURCE = { id: 'abc', title: 'Why do we shiver', channelTitle: 'x', views: 2_000_000, seconds: 300, publishedAt: '2019-01-01T00:00:00Z', query: 'q' };
const CLONE = { refAudio: 'voice/mine.wav', refText: 'voice/mine.txt', lang: 'en', engine: 'voxcpm2' };

test('the render speaks in the video\'s own voice, else the channel\'s', () => {
  const cfg = makeCfg('/ch', { render: { python: '/py', voice: 'Hugh', clone: CLONE } });
  const args = (voice) => renderCommand(cfg, 'v1', { voice })[1];
  const channel = args(null);
  assert.equal(channel[channel.indexOf('--ref-audio') + 1], 'voice/mine.wav', 'the channel clones its voice');
  const system = args({ kind: 'system', name: 'Maeve' });
  assert.ok(!system.includes('--tts'), 'a system voice is no clone');
  assert.equal(system[system.indexOf('--voice') + 1], 'Maeve');
  const other = args({ kind: 'clone', name: 'voz-2' });
  assert.equal(other[other.indexOf('--ref-audio') + 1], 'voice/voz-2.wav');
  assert.equal(other[other.indexOf('--ref-text') + 1], 'voice/voz-2.txt');
  assert.equal(other[other.indexOf('--tts-engine') + 1], 'voxcpm2', 'the channel\'s clone settings stay');
  assert.equal(voiceLabel(cfg, { kind: 'system', name: 'Maeve' }), 'Maeve (system voice)');
  assert.equal(voiceLabel(cfg, null), 'your voice (mine)');
});

test('a video is narrated in the take heard last, and another voice never gets the channel\'s seed', () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'voice'));
  const cfg = makeCfg(root, { render: { python: '/py', clone: { ...CLONE } } });
  const seed = (voice) => { const a = renderCommand(cfg, 'v1', { voice })[1]; const i = a.indexOf('--tts-seed'); return i < 0 ? null : a[i + 1]; };
  const voz2 = { kind: 'clone', name: 'voz-2' };
  assert.equal(seed(null), null, 'never tested');
  fs.writeFileSync(path.join(root, 'voice', 'mine.json'), JSON.stringify({ testSeed: 11 }));
  assert.equal(seed(null), '11');
  assert.equal(seed({ kind: 'clone', name: 'mine' }), '11');
  cfg.render.clone.seed = 99;
  assert.equal(seed(null), '99', 'a kept seed comes first');
  assert.equal(seed(voz2), null, '99 is a take of another voice');
  fs.writeFileSync(path.join(root, 'voice', 'voz-2.json'), JSON.stringify({ testSeed: 22 }));
  assert.equal(seed(voz2), '22');
});

async function setup() {
  const root = tmpDir();
  const cfg = makeCfg(root, { render: { python: process.execPath, voice: 'Hugh' } });
  cfg.paths.configFile = path.join(root, 'wbp.config.json');
  fs.mkdirSync(path.join(root, 'voice'), { recursive: true });
  for (const ext of ['wav', 'txt']) fs.writeFileSync(path.join(root, 'voice', `mine.${ext}`), 'x');
  const store = new Store(cfg.paths.data);
  let job = store.create({ source: SOURCE, research: { score: 3 } });
  job = store.update(job.id, { stage: 'approved', script: scriptJson({ script: 'Short words here.' }) });
  const local = path.join(cfg.paths.output, job.id, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.output, job.id, 'script.md'), toMarkdown(job));
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/show')) return new Response(JSON.stringify({ voices: ['default', 'Hugh', 'Maeve'] }));
    return new Response('{}');
  };
  const { server, app, port } = await startServer({ cfg, port: 0, fetchImpl });
  const call = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { cfg, job, local, call, close: () => { server.close(); app.stopActivity?.(); } };
}

test('the page offers every voice, and a video keeps the one chosen', async () => {
  const s = await setup();
  try {
    const v = await s.call('GET', '/api/voices');
    assert.deepEqual(v.json.system, ['Hugh', 'Maeve'], 'Phonon\'s voices, without "default"');
    assert.deepEqual(v.json.clones.map((c) => c.name), ['mine']);
    assert.equal(v.json.channel.label, 'Hugh (system voice)');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'clone', name: 'nobody' } })).status, 400);
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'system', name: 'Robot' } })).status, 400);

    // A render made with Hugh: changing the voice clears the scenes' voices and the video, not the drawings.
    for (const f of ['scene_01.wav', 'scene_02.wav', 'scene_01.png', 'video.mp4']) fs.writeFileSync(path.join(s.local, f), 'x');
    const r = await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'clone', name: 'mine' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.job.voice, { kind: 'clone', name: 'mine' });
    assert.equal(r.json.voice.label, 'your voice (mine)');
    assert.deepEqual(fs.readdirSync(s.local).sort(), ['scene_01.png'], 'voices and video go; the drawing stays');

    const back = await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: null });
    assert.equal(back.json.job.voice, null, 'back to the channel\'s voice');
  } finally {
    s.close();
  }
});

test('a recording has no narrator to choose, and a rendered video must be unattached first', async () => {
  const s = await setup();
  try {
    fs.writeFileSync(path.join(s.cfg.paths.output, s.job.id, 'narration.json'), '{}');
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'system', name: 'Maeve' } })).status, 400);
    fs.rmSync(path.join(s.cfg.paths.output, s.job.id, 'narration.json'));
    new Store(s.cfg.paths.data).update(s.job.id, { stage: 'rendered' });
    assert.equal((await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'system', name: 'Maeve' } })).status, 409);
  } finally {
    s.close();
  }
});

test('several scenes are improved in one render, each with its own note', async () => {
  const cfg = makeCfg('/ch', { render: { python: '/py' } });
  const args = renderCommand(cfg, 'v1', { improveNotes: { 3: 'Colombian hats', 6: '' } })[1];
  assert.deepEqual(JSON.parse(args[args.indexOf('--improve-notes') + 1]), { 3: 'Colombian hats', 6: '' });
  const s = await setup();
  try {
    for (const bad of [{}, [], { x: 'a' }, { 0: 'a' }, 'text']) {
      assert.equal((await s.call('POST', '/api/run', { action: 'render', id: s.job.id, improveNotes: bad })).status, 400, JSON.stringify(bad));
    }
  } finally {
    s.close();
  }
});

test('a voice can be renamed and deleted, without breaking what uses it', async () => {
  const s = await setup();
  const dir = path.join(s.cfg.paths.root, 'voice');
  fs.mkdirSync(path.join(dir, 'pruebas'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pruebas', 'mine.wav'), 'x');
  for (const ext of ['wav', 'txt']) fs.writeFileSync(path.join(dir, `other.${ext}`), 'x');
  try {
    await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: { kind: 'clone', name: 'mine' } });
    const use = await s.call('POST', '/api/voice/mine/use', {});
    assert.equal(use.status, 200, JSON.stringify(use.json));

    assert.equal((await s.call('POST', '/api/voice/mine/rename', { to: 'other' })).status, 409, 'not over another voice');
    assert.equal((await s.call('POST', '/api/voice/mine/rename', { to: '../x' })).status, 400);
    const r = await s.call('POST', '/api/voice/mine/rename', { to: 'mi voz' });
    assert.equal(r.status, 200);
    assert.ok(fs.existsSync(path.join(dir, 'mi_voz.wav')) && fs.existsSync(path.join(dir, 'pruebas', 'mi_voz.wav')));
    assert.ok(!fs.existsSync(path.join(dir, 'mine.wav')));
    assert.equal(JSON.parse(fs.readFileSync(s.cfg.paths.configFile, 'utf8')).render.clone.refAudio, 'voice/mi_voz.wav', 'the channel follows');
    assert.deepEqual(new Store(s.cfg.paths.data).get(s.job.id).voice, { kind: 'clone', name: 'mi_voz' }, 'the video follows');

    assert.equal((await s.call('DELETE', '/api/voice/mi_voz')).status, 409, 'it narrates new videos');
    await s.call('POST', '/api/voice/other/use', {});
    const used = await s.call('DELETE', '/api/voice/mi_voz');
    assert.equal(used.status, 409, 'a video waiting to be rendered chose it');
    assert.match(used.json.error, /Change its voice first/);
    await s.call('PUT', `/api/jobs/${s.job.id}/voice`, { voice: null });
    fs.writeFileSync(path.join(dir, 'mi_voz.wav'), 'the recording');
    const del = await s.call('DELETE', '/api/voice/mi_voz');
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(path.join(dir, 'mi_voz.wav')));
    const kept = path.join(s.cfg.paths.root, del.json.deleted);
    assert.equal(fs.readFileSync(path.join(kept, 'mi_voz.wav'), 'utf8'), 'the recording', 'kept in voice/deleted, not replaced by its test');
    assert.ok(fs.existsSync(path.join(kept, 'pruebas', 'mi_voz.wav')));
    assert.deepEqual((await s.call('GET', '/api/voices')).json.clones.map((c) => c.name), ['other']);
  } finally {
    s.close();
  }
});
