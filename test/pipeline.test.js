import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { toMarkdown } from '../src/review.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply, scriptJson, fakeYouTubeResearch, fakeUploader, words } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');

function oldVideo(id, views, over = {}) {
  return { id, title: `Old hit ${id}`, channelTitle: 'c', views, seconds: 240, publishedAt: '2019-03-01T00:00:00Z', ...over };
}

function tick(ctx, id) {
  const file = path.join(ctx.cfg.paths.output, id, 'script.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('- [ ]', '- [x]'));
}

// What local/render.py leaves behind.
function fakeLocalRender(ctx, id) {
  const dir = path.join(ctx.cfg.paths.output, id, 'local');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), 'fake mp4 bytes');
  return path.join(dir, 'video.mp4');
}

test('the whole flow: research, draft, review gate, local render, upload', async () => {
  const root = tmpDir();
  const research = fakeYouTubeResearch({
    old: [oldVideo('a', 5_000_000), oldVideo('b', 3_000_000), oldVideo('small', 10_000), oldVideo('long', 9_000_000, { seconds: 3600 })],
    recent: { 'Old hit a': [{ id: 'r1', views: 900_000 }, { id: 'r2', views: 400_000 }], 'Old hit b': [{ id: 'r3', views: 2000 }] },
  });
  const ollama = fakeOllama([ollamaReply(scriptJson())]);
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { ollama, research, uploader, now: NOW });

  const ideas = await P.research(ctx, ['survival science']);
  assert.deepEqual(ideas.map((i) => i.source.id), ['b', 'a'], 'the uncrowded topic ranks first; small and long are dropped');
  assert.equal((await P.research(ctx, ['survival science'])).length, 0, 'known sources are not added twice');

  const [job] = await P.draft(ctx);
  assert.equal(job.source.id, 'b');
  assert.equal(job.stage, 'scripted');
  assert.equal(job.scriptMeta.model, 'ollama/gemma4:31b');
  assert.equal(job.spend, undefined, 'nothing is paid for');
  const req = ollama.calls[0];
  assert.equal(req.url, 'http://localhost:11434/api/chat');
  assert.match(req.body.messages[1].content, /Old hit b/);

  assert.throws(() => P.approve(ctx, job.id), /2 claim\(s\).*not ticked/s);
  assert.throws(() => P.attach(ctx, job.id, fakeLocalRender(ctx, job.id)), /attach a video to an approved script/);

  tick(ctx, job.id);
  P.approve(ctx, job.id);
  assert.match(ctx.logs.at(-1), /about 3\.3 min of narration\. Render it on this machine: python local\/render\.py output\//);
  assert.doesNotMatch(ctx.logs.at(-1), /\$/);

  const a = P.attach(ctx, job.id, path.join(root, 'output', job.id, 'local', 'video.mp4'));
  assert.equal(a.stage, 'rendered');
  assert.equal(a.video.file, `output/${job.id}/video.mp4`);
  assert.ok(fs.existsSync(path.join(root, a.video.file)));

  fs.writeFileSync(path.join(root, 'output', job.id, 'thumbnail.png'), 'png');
  const [up] = await P.upload(ctx);
  assert.equal(up.stage, 'uploaded');
  assert.equal(up.youtube.url, 'https://youtu.be/yt1');
  const res = uploader.uploads[0].resource;
  assert.equal(res.status.privacyStatus, 'private');
  assert.match(res.snippet.description, /Drawings, narration and animation generated with AI\.$/, 'AI disclosure line is appended');
  assert.doesNotMatch(res.snippet.description, /Golpo/);
  assert.equal(uploader.thumbs.length, 1);
  assert.deepEqual(ctx.store.get(job.id).history.map((h) => h.to), ['scripted', 'approved', 'rendered', 'uploaded']);
});

function approvedJob(ctx, scriptWords = 500) {
  const j = ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' } });
  return ctx.store.update(j.id, { stage: 'approved', script: scriptJson({ script: words(scriptWords) }) });
}

test('a failed draft goes back to idea on retry; Ollama being down is reported', async () => {
  const ctx = makeCtx(tmpDir(), { ollama: async () => { throw new Error('ECONNREFUSED'); } });
  const idea = ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' }, research: { score: 1 } });
  assert.deepEqual(await P.draft(ctx), []);
  const f = ctx.store.get(idea.id);
  assert.equal(f.stage, 'failed');
  assert.match(f.lastError, /Is the Ollama app running/);
  assert.equal(P.retry(ctx, idea.id).stage, 'idea');
  assert.throws(() => P.retry(ctx, idea.id), /is idea, not failed/);
});

test('retry puts a failed upload back to rendered', () => {
  const ctx = makeCtx(tmpDir());
  const j = approvedJob(ctx);
  ctx.store.update(j.id, { stage: 'rendered' });
  ctx.store.fail(j.id, 'upload', new Error('network'));
  assert.equal(P.retry(ctx, j.id).stage, 'rendered');
});

test('approve refuses a script whose narration was deleted', () => {
  const root = tmpDir();
  const ctx = makeCtx(root, { ollama: fakeOllama([ollamaReply(scriptJson())]) });
  const idea = ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' }, research: { score: 1 } });
  return P.draft(ctx).then(() => {
    const file = path.join(root, 'output', idea.id, 'script.md');
    const md = fs.readFileSync(file, 'utf8').replaceAll('- [ ]', '- [x]').replace(/## Script\n[\s\S]*?\n## Claims/, '## Script\n\n## Claims');
    fs.writeFileSync(file, md);
    assert.throws(() => P.approve(ctx, idea.id), /"## Script" section .* is empty/);
  });
});

test('scheduled uploads take one free slot each', () => {
  const root = tmpDir();
  const cfg = makeCfg(root, { youtube: { schedule: { enabled: true, timesUtc: ['15:00', '09:30'], minDaysFromNow: 1 } } });
  const ctx = makeCtx(root, { cfg });
  const slots = P.nextSlots(cfg, ctx.store, 3, NOW);
  assert.deepEqual(slots, ['2026-12-19T09:30:00.000Z', '2026-12-19T15:00:00.000Z', '2026-12-20T09:30:00.000Z']);
  const j = ctx.store.create({});
  ctx.store.update(j.id, { youtube: { publishAt: slots[0] } });
  assert.equal(P.nextSlots(cfg, ctx.store, 1, NOW)[0], slots[1]);
});

test('a scheduled upload goes up private with publishAt', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root, { youtube: { privacyStatus: 'public', schedule: { enabled: true, timesUtc: ['15:00'], minDaysFromNow: 1 } } });
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { cfg, uploader, now: NOW });
  const j = approvedJob(ctx);
  fs.mkdirSync(path.join(root, 'output', j.id), { recursive: true });
  ctx.store.update(j.id, { stage: 'rendered', video: { file: `output/${j.id}/video.mp4` } });
  await P.upload(ctx);
  const s = uploader.uploads[0].resource.status;
  assert.equal(s.privacyStatus, 'private');
  assert.equal(s.publishAt, '2026-12-19T15:00:00.000Z');
});

test('review.required false approves without a person, and says so', async () => {
  const root = tmpDir();
  const ctx = makeCtx(root, { cfg: makeCfg(root, { review: { required: false } }), ollama: fakeOllama([ollamaReply(scriptJson())]) });
  ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' }, research: { score: 1 } });
  const [j] = await P.draft(ctx);
  assert.equal(j.stage, 'approved');
  assert.equal(j.approvedBy, 'auto');
});

test('reject only drops ideas and scripts', () => {
  const ctx = makeCtx(tmpDir());
  const j = approvedJob(ctx);
  assert.throws(() => P.reject(ctx, j.id), /only ideas, briefs and scripts/);
  const k = ctx.store.create({});
  assert.equal(P.reject(ctx, k.id, 'off-topic').stage, 'rejected');
});

test('attach takes the rendered video, once', async () => {
  const root = tmpDir();
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { uploader });
  const j = approvedJob(ctx);
  assert.throws(() => P.attach(ctx, j.id, path.join(root, 'missing.mp4')), /No file/);
  const mp4 = fakeLocalRender(ctx, j.id);
  const a = P.attach(ctx, j.id, mp4);
  assert.equal(a.stage, 'rendered');
  assert.equal(a.video.source, mp4);
  assert.throws(() => P.attach(ctx, j.id, mp4), /is rendered/);
  await P.upload(ctx);
  assert.equal(ctx.store.get(j.id).stage, 'uploaded');
});

test('subtitles travel with the attached video and go up after it', async () => {
  const root = tmpDir();
  const uploader = fakeUploader();
  uploader.captionsSent = [];
  uploader.setCaptions = async (id, file, opts) => { uploader.captionsSent.push({ id, file, ...opts }); };
  const cfg = makeCfg(root, { youtube: { defaultLanguage: 'es' } });
  const ctx = makeCtx(root, { cfg, uploader });
  const j = approvedJob(ctx);
  const mp4 = fakeLocalRender(ctx, j.id);
  fs.writeFileSync(mp4.replace(/\.mp4$/, '.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHola.\n\n');
  P.attach(ctx, j.id, mp4);
  const srt = path.join(cfg.paths.output, j.id, 'video.srt');
  assert.ok(fs.existsSync(srt), 'copied next to the attached video');
  await P.upload(ctx);
  assert.deepEqual(uploader.captionsSent, [{ id: 'yt1', file: srt, language: 'es' }]);
  assert.equal(ctx.store.get(j.id).youtube.captions, 'es');
});

test('subtitles: a failed or not allowed caption upload never undoes the video upload', async () => {
  for (const kind of ['refused', 'no scope']) {
    const root = tmpDir();
    const uploader = fakeUploader();
    if (kind === 'no scope') uploader.captions = false;
    uploader.setCaptions = async () => { throw new Error('Subtitles 403: nope'); };
    const ctx = makeCtx(root, { uploader });
    const j = approvedJob(ctx);
    const mp4 = fakeLocalRender(ctx, j.id);
    fs.writeFileSync(mp4.replace(/\.mp4$/, '.srt'), '');
    P.attach(ctx, j.id, mp4);
    await P.upload(ctx);
    assert.equal(ctx.store.get(j.id).stage, 'uploaded', kind);
    assert.ok(ctx.logs.some((l) => /YouTube Studio/.test(l)), `${kind}: says where to add them by hand`);
  }
});

test('unattach takes the subtitles away with the video', () => {
  const root = tmpDir();
  const ctx = makeCtx(root);
  const j = approvedJob(ctx);
  const mp4 = fakeLocalRender(ctx, j.id);
  fs.writeFileSync(mp4.replace(/\.mp4$/, '.srt'), '');
  P.attach(ctx, j.id, mp4);
  P.unattach(ctx, j.id);
  assert.ok(!fs.existsSync(path.join(ctx.cfg.paths.output, j.id, 'video.srt')));
});

test('editing an approved script takes away the video made from the old words', () => {
  const root = tmpDir();
  const ctx = makeCtx(root, { now: NOW });
  const j = approvedJob(ctx);
  const mp4 = fakeLocalRender(ctx, j.id);
  const local = path.dirname(mp4);
  fs.writeFileSync(path.join(local, 'video.srt'), '');
  fs.writeFileSync(path.join(local, 'review.json'), '{}');
  fs.writeFileSync(path.join(local, 'scene_01.png'), 'kept');
  const elsewhere = path.join(root, 'copy.mp4');
  fs.copyFileSync(mp4, elsewhere);
  fs.utimesSync(elsewhere, new Date(NOW - 60_000), new Date(NOW - 60_000));
  const md = toMarkdown(j).replaceAll('- [ ]', '- [x]');
  P.editApproved(ctx, j.id, md);
  for (const f of ['video.mp4', 'video.srt', 'review.json']) assert.ok(!fs.existsSync(path.join(local, f)), `${f} is stale`);
  assert.ok(fs.existsSync(path.join(local, 'scene_01.png')), 'the scenes stay, so only what changed is redone');
  assert.throws(() => P.attach(ctx, j.id, elsewhere), /made before the script was edited/);
  const fresh = fakeLocalRender(ctx, j.id);
  assert.equal(P.attach(ctx, j.id, fresh).stage, 'rendered', 'a new render is accepted');
});

test('proofreading applied to an approved script sets its video aside, and a learned pronunciation re-voices its scenes', async () => {
  const { proofread } = await import('../src/proofread.js');
  const root = tmpDir();
  const reply = { issues: [{ kind: 'spelling', quote: 'word1 word2', fix: 'word1 Word2', problem: 'p' }], say: [{ word: 'Wilfran', as: 'Uílfran', why: 'w' }] };
  const ctx = makeCtx(root, { now: NOW, ollama: fakeOllama([ollamaReply(reply)]) });
  const j = approvedJob(ctx, 20);
  const dir = path.join(ctx.cfg.paths.output, j.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'script.md'), toMarkdown(j).replace('word1 word2', 'word1 word2 Wilfran'));
  const mp4 = fakeLocalRender(ctx, j.id);
  const local = path.dirname(mp4);
  fs.writeFileSync(path.join(local, 'scenes.json'), JSON.stringify({ scenes: [{ n: 1, narration: 'Hola Wilfran.' }, { n: 2, narration: 'Adiós.' }] }));
  for (const n of [1, 2]) fs.writeFileSync(path.join(local, `scene_0${n}.wav`), 'wav');
  await proofread(ctx, j.id, { apply: true });
  assert.ok(!fs.existsSync(mp4), 'the stale video is gone');
  assert.ok(ctx.store.get(j.id).editedAt);
  assert.ok(!fs.existsSync(path.join(local, 'scene_01.wav')), 'the scene saying Wilfran is spoken again');
  assert.ok(fs.existsSync(path.join(local, 'scene_02.wav')), 'the others are kept');
});
