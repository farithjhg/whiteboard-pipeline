import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseDuration, cleanMetadata, videoResource, YouTubeUploader, grantedScopes, tokenPath, CAPTION_SCOPE, UPLOAD_SCOPE } from '../src/youtube.js';
import { makeCfg, tmpDir } from './helpers.js';

test('parseDuration reads ISO 8601 durations', () => {
  assert.equal(parseDuration('PT4M13S'), 253);
  assert.equal(parseDuration('PT1H2M'), 3720);
  assert.equal(parseDuration('P1DT1S'), 86401);
  assert.equal(parseDuration('PT0S'), 0);
  assert.equal(parseDuration('nope'), null);
});

test('cleanMetadata keeps within YouTube limits', () => {
  const m = cleanMetadata({ title: `<b>${'x'.repeat(120)}`, description: 'a<>b'.repeat(2000), tags: ['one', 'one', 'two, three', 'with space', ...Array(200).fill('t').map((t, i) => `${t}${i}`)] });
  assert.equal(m.title.length, 100);
  assert.ok(!/[<>]/.test(m.title + m.description));
  assert.ok(Buffer.byteLength(m.description) <= 5000);
  assert.deepEqual(m.tags.slice(0, 3), ['one', 'two three', 'with space']);
  const len = m.tags.reduce((s, t, i) => s + t.length + (t.includes(' ') ? 2 : 0) + (i ? 1 : 0), 0);
  assert.ok(len <= 500, `tags take ${len} characters`);
});

test('videoResource: public unless scheduled', () => {
  const cfg = makeCfg('/x', { youtube: { privacyStatus: 'public' } });
  const meta = { title: 't', description: 'd', tags: [] };
  assert.equal(videoResource(meta, cfg, null).status.privacyStatus, 'public');
  assert.equal(videoResource(meta, cfg, null).status.publishAt, undefined);
  const s = videoResource(meta, cfg, '2026-12-19T15:00:00.000Z').status;
  assert.equal(s.privacyStatus, 'private');
  assert.equal(s.selfDeclaredMadeForKids, false);
  assert.equal(s.containsSyntheticMedia, false);
});

// A stand-in for YouTube's resumable upload endpoint. The first PUT is cut
// off after `cutAt` bytes, as a dropped connection would.
function fakeYouTube({ cutAt }) {
  const state = { got: Buffer.alloc(0), puts: 0, starts: 0, resource: null, headers: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    if (req.method === 'POST') {
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        state.starts++;
        state.resource = JSON.parse(Buffer.concat(chunks));
        res.writeHead(200, { Location: `http://127.0.0.1:${server.address().port}/session` }).end();
      });
      return;
    }
    state.headers.push(req.headers);
    if (req.headers['content-range']?.startsWith('bytes */')) {
      req.resume();
      res.writeHead(308, state.got.length ? { Range: `bytes=0-${state.got.length - 1}` } : {}).end();
      return;
    }
    state.puts++;
    const first = state.puts === 1;
    req.on('data', (c) => {
      if (first) {
        const room = cutAt - state.got.length;
        if (room > 0) state.got = Buffer.concat([state.got, c.subarray(0, room)]);
        if (state.got.length >= cutAt) req.socket.destroy();
      } else state.got = Buffer.concat([state.got, c]);
    });
    req.on('end', () => {
      if (!first) res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'vid123' }));
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })));
}

test('resumable upload picks up where a dropped connection left off', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'video.mp4');
  const bytes = Buffer.alloc(3 * 1024 * 1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  fs.writeFileSync(file, bytes);
  const { server, state, base } = await fakeYouTube({ cutAt: 1024 * 1024 });
  const realFetch = fetch;
  // Point the uploader's fixed googleapis URL at the local server.
  const fetchImpl = (url, init) => realFetch(String(url).replace('https://www.googleapis.com/upload/youtube/v3', base), init);
  const sessions = [];
  try {
    const up = new YouTubeUploader({ token: 't', fetchImpl, sleep: async () => {} });
    const out = await up.upload({ file, resource: { snippet: { title: 'x' } }, notifySubscribers: false, onSession: (u) => sessions.push(u) });
    assert.deepEqual(out, { id: 'vid123' });
    assert.equal(state.starts, 1);
    assert.equal(sessions.length, 1, 'session URL handed back before bytes go out');
    assert.deepEqual(state.resource, { snippet: { title: 'x' } });
    assert.ok(state.puts >= 2);
    const resumeHeaders = state.headers.at(-1);
    assert.match(resumeHeaders['content-range'], /^bytes \d+-3145727\/3145728$/);
    assert.ok(state.got.equals(bytes), 'server ends up with the exact file');
  } finally {
    server.close();
  }
});

test('a saved session that YouTube finished returns the video without re-sending', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.headers['Content-Range']);
    return new Response(JSON.stringify({ id: 'done1' }), { status: 200 });
  };
  const dir = tmpDir();
  const file = path.join(dir, 'v.mp4');
  fs.writeFileSync(file, 'abc');
  const up = new YouTubeUploader({ token: 't', fetchImpl, sleep: async () => {} });
  assert.deepEqual(await up.upload({ file, resource: {}, sessionUrl: 'https://s' }), { id: 'done1' });
  assert.deepEqual(calls, ['bytes */3']);
});

test('subtitles go up as one multipart captions.insert with the .srt', async () => {
  const dir = tmpDir();
  const srt = path.join(dir, 'video.srt');
  fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\nAjá, compadre.\n\n');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ id: 'cap1' }) };
  };
  const u = new YouTubeUploader({ token: 'tok', fetchImpl });
  assert.deepEqual(await u.setCaptions('vid9', srt, { language: 'es' }), { id: 'cap1' });
  const { url, init } = calls[0];
  assert.match(url, /\/upload\/youtube\/v3\/captions\?uploadType=multipart&part=snippet$/);
  assert.equal(init.headers.Authorization, 'Bearer tok');
  const boundary = /boundary=(\S+)/.exec(init.headers['Content-Type'])[1];
  const body = init.body.toString('utf8');
  const parts = body.split(`--${boundary}`);
  assert.equal(parts.at(-1).trim(), '--', 'closed with the final boundary');
  const meta = JSON.parse(parts[1].split('\r\n\r\n')[1]);
  assert.deepEqual(meta, { snippet: { videoId: 'vid9', language: 'es', name: '', isDraft: false } });
  assert.match(parts[2], /Ajá, compadre\./);
});

test('subtitles: a sign-in without the captions scope is refused before calling YouTube', async () => {
  const dir = tmpDir();
  let called = false;
  const u = new YouTubeUploader({ token: 't', captions: false, fetchImpl: async () => { called = true; } });
  await assert.rejects(u.setCaptions('v', path.join(dir, 'x.srt')), /wbp auth-youtube/);
  assert.equal(called, false);
  const denied = new YouTubeUploader({ token: 't', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'Request had insufficient authentication scopes.' } }) }) });
  fs.writeFileSync(path.join(dir, 'x.srt'), '');
  await assert.rejects(denied.setCaptions('v', path.join(dir, 'x.srt')), /403.*wbp auth-youtube/);
});

test('grantedScopes reads the scopes of the saved sign-in', () => {
  const dir = tmpDir();
  assert.deepEqual(grantedScopes(dir), []);
  fs.writeFileSync(tokenPath(dir), JSON.stringify({ refresh_token: 'r', scope: `${UPLOAD_SCOPE} ${CAPTION_SCOPE}` }));
  assert.ok(grantedScopes(dir).includes(CAPTION_SCOPE));
  fs.writeFileSync(tokenPath(dir), JSON.stringify({ refresh_token: 'r', scope: UPLOAD_SCOPE }));
  assert.ok(!grantedScopes(dir).includes(CAPTION_SCOPE));
});
