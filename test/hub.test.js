// One App for every channel: each under /c/<id>/, with its own data and keys,
// and channels created, edited and taken out from the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startHub } from '../src/ui/hub.js';
import { loadConfig } from '../src/config.js';
import { tmpDir } from './helpers.js';

function channel(root, name, env = '') {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'wbp.config.json'), '{}\n');
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ name: name.toUpperCase(), language: 'Spanish' }));
  if (env) fs.writeFileSync(path.join(dir, '.env'), env);
  return dir;
}

async function hub(home, open) {
  const s = await startHub({ port: 0, home, open, fetchImpl: async () => new Response('{}') });
  const call = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${s.port}${url}`, { method, redirect: 'manual', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, location: res.headers.get('location'), json: await res.json().catch(() => null) };
  };
  return { ...s, call, close: () => s.server.close() };
}

test('a channel\'s keys stay with that channel', () => {
  const root = tmpDir();
  const before = process.env.YOUTUBE_CLIENT_ID;
  delete process.env.YOUTUBE_CLIENT_ID;
  const a = loadConfig(channel(root, 'a', 'YOUTUBE_CLIENT_ID=from-a\n'));
  const b = loadConfig(channel(root, 'b'));
  assert.equal(a.env.youtubeClientId, 'from-a');
  assert.equal(b.env.youtubeClientId, undefined, 'b never gets a\'s key');
  assert.equal(process.env.YOUTUBE_CLIENT_ID, undefined, 'nothing is put in the shared environment');
  if (before !== undefined) process.env.YOUTUBE_CLIENT_ID = before;
});

test('each channel is served under its own address, with its own data', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const a = channel(root, 'alpha', 'YOUTUBE_CLIENT_ID=x\nYOUTUBE_CLIENT_SECRET=y\n');
  const b = channel(root, 'beta');
  const s = await hub(home, [a, b]);
  try {
    assert.equal((await s.call('GET', '/')).location, '/c/beta/', 'opens on the last one named');
    assert.equal((await s.call('GET', '/c/alpha/api/state')).json.channel, 'alpha');
    assert.equal((await s.call('GET', '/c/beta/api/state')).json.channel, 'beta');
    const list = (await s.call('GET', '/c/alpha/api/channels')).json.channels;
    assert.deepEqual(list.map((c) => [c.id, c.name, c.youtube]), [['alpha', 'ALPHA', true], ['beta', 'BETA', false]]);
    assert.equal((await s.call('GET', '/c/nope/api/state')).status, 404);
    assert.ok(fs.existsSync(path.join(home, 'channels.json')));
  } finally {
    s.close();
  }
  const again = await hub(home, []);
  try {
    assert.deepEqual(again.hub.list.map((c) => c.id), ['alpha', 'beta'], 'the list is kept');
  } finally {
    again.close();
  }
});

test('channels are created, edited and taken out from the page', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const s = await hub(home, []);
  try {
    assert.equal((await s.call('GET', '/')).location, '/c/_/#/channels', 'no channel yet: the Channels page');
    assert.equal((await s.call('GET', '/c/_/api/state')).json.noChannel, true);
    assert.equal((await s.call('POST', '/api/channels', { name: '' })).status, 400, 'a channel needs a name');
    assert.equal((await s.call('POST', '/api/channels', { name: 'X', format: 'movie' })).status, 400);

    const dir = path.join(root, 'cuentos');
    const made = await s.call('POST', '/api/channels', { name: 'Cuentos del Río', language: 'Spanish', languageCode: 'es', format: 'story', motifs: ['canoa: a wooden canoe'], dir });
    assert.equal(made.status, 201);
    assert.equal(made.json.id, 'cuentos');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'channel.json'), 'utf8')),
      { name: 'Cuentos del Río', language: 'Spanish', languageCode: 'es', format: 'story', motifs: ['canoa: a wooden canoe'] });
    assert.equal((await s.call('GET', '/c/cuentos/api/state')).json.channel, 'cuentos');
    assert.equal((await s.call('POST', '/api/channels', { name: 'Again', dir })).status, 409, 'not over a folder in use');

    const edited = await s.call('PUT', '/c/cuentos/api/channels/cuentos', { name: 'Cuentos', audience: 'kids', region: 'co' });
    assert.equal(edited.status, 400, 'region is two capital letters');
    const ok = await s.call('PUT', '/api/channels/cuentos', { name: 'Cuentos', audience: 'kids', format: '' });
    assert.equal(ok.json.name, 'Cuentos');
    assert.deepEqual(ok.json.profile, { name: 'Cuentos', language: 'Spanish', languageCode: 'es', motifs: ['canoa: a wooden canoe'], audience: 'kids' }, 'an emptied field goes away');

    const old = channel(root, 'viejo');
    assert.equal((await s.call('POST', '/api/channels', { existing: path.join(root, 'nothing') })).status, 400);
    assert.equal((await s.call('POST', '/api/channels', { existing: old })).json.id, 'viejo');

    const gone = await s.call('DELETE', '/api/channels/cuentos');
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.json.channels.map((c) => c.id), ['viejo']);
    assert.ok(fs.existsSync(path.join(dir, 'channel.json')), 'its folder stays');
    assert.equal((await s.call('GET', '/c/cuentos/api/state')).status, 404);
  } finally {
    s.close();
  }
});

test('another site can neither read nor create channels', async () => {
  const root = tmpDir();
  const s = await hub(path.join(root, 'home'), [channel(root, 'a')]);
  const ask = (method, headers, body) => new Promise((resolve) => {
    const q = http.request({ host: '127.0.0.1', port: s.port, path: '/api/channels', method, headers }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
    q.end(body);
  });
  try {
    const dir = path.join(root, 'planted');
    const body = JSON.stringify({ name: 'X', dir });
    assert.equal(await ask('POST', { origin: 'https://evil.example', 'content-type': 'text/plain' }, body), 403);
    assert.equal(await ask('GET', { host: 'evil.example' }), 403, 'DNS rebinding');
    assert.equal(fs.existsSync(dir), false);
  } finally { s.close(); }
});

test('a channel with broken settings does not stop the others', async () => {
  const root = tmpDir();
  const bad = channel(root, 'bad');
  fs.writeFileSync(path.join(bad, 'wbp.config.json'), '{ broken');
  const s = await hub(path.join(root, 'home'), [channel(root, 'good'), bad]);
  try {
    assert.equal((await s.call('GET', '/c/good/api/state')).status, 200);
    const list = (await s.call('GET', '/api/channels')).json.channels;
    assert.equal(list.find((c) => c.id === 'good').error, null);
    assert.match(list.find((c) => c.id === 'bad').error, /can't be read/);
    assert.equal((await s.call('GET', '/c/bad/api/state')).status, 500);
  } finally { s.close(); }
});

test('one render at a time across every channel', async () => {
  const root = tmpDir();
  const s = await hub(path.join(root, 'home'), [channel(root, 'a'), channel(root, 'b')]);
  let end;
  try {
    const { apps } = s.hub;
    apps.get('a').tasks.start({ action: 'render', jobId: 'v1', label: 'Render v1' }, () => new Promise((r) => { end = r; }));
    assert.deepEqual(apps.get('b').renderingElsewhere(), { channel: 'a', jobId: 'v1' });
    assert.equal(apps.get('a').renderingElsewhere(), null);
  } finally { end?.(); s.close(); }
});
