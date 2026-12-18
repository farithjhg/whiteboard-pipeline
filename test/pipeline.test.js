import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { GolpoError } from '../src/golpo.js';
import { tmpDir, makeCtx, makeCfg, fakeAnthropic, claudeMessage, scriptJson, fakeYouTubeResearch, fakeGolpo, fakeUploader, words } from './helpers.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-18T12:00:00Z');

function oldVideo(id, views, over = {}) {
  return { id, title: `Old hit ${id}`, channelTitle: 'c', views, seconds: 240, publishedAt: '2019-03-01T00:00:00Z', ...over };
}

function tick(ctx, id) {
  const file = path.join(ctx.cfg.paths.output, id, 'script.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('- [ ]', '- [x]'));
}

test('the whole flow: research, draft, review gate, render, upload', async () => {
  const root = tmpDir();
  const research = fakeYouTubeResearch({
    old: [oldVideo('a', 5_000_000), oldVideo('b', 3_000_000), oldVideo('small', 10_000), oldVideo('long', 9_000_000, { seconds: 3600 })],
    recent: { 'Old hit a': [{ id: 'r1', views: 900_000 }, { id: 'r2', views: 400_000 }], 'Old hit b': [{ id: 'r3', views: 2000 }] },
  });
  const anthropic = fakeAnthropic([claudeMessage(scriptJson())]);
  const golpo = fakeGolpo();
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { anthropic, research, golpo, uploader, now: NOW });

  const ideas = await P.research(ctx, ['survival science']);
  assert.deepEqual(ideas.map((i) => i.source.id), ['b', 'a'], 'the uncrowded topic ranks first; small and long are dropped');
  assert.equal((await P.research(ctx, ['survival science'])).length, 0, 'known sources are not added twice');

  const [job] = await P.draft(ctx);
  assert.equal(job.source.id, 'b');
  assert.equal(job.stage, 'scripted');
  assert.equal(job.spend.claudeUsd, 0.044);
  const req = anthropic.calls[0];
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.match(req.messages[0].content, /Old hit b/);

  assert.throws(() => P.approve(ctx, job.id), /2 claim\(s\).*not ticked/s);
  assert.equal(await render(ctx), 0, 'nothing renders before approval');

  tick(ctx, job.id);
  P.approve(ctx, job.id);
  assert.match(ctx.logs.at(-1), /renders as 4 min for about \$8\.00/);

  const rendered = await P.render(ctx);
  assert.equal(rendered.length, 1);
  assert.equal(golpo.submitted[0].timing, '4');
  const r = ctx.store.get(job.id);
  assert.equal(r.golpo.jobId, 'golpo-1');
  assert.equal(r.spend.golpoUsdEstimate, 8);
  assert.ok(fs.existsSync(path.join(root, r.video.file)));

  fs.writeFileSync(path.join(root, 'output', job.id, 'thumbnail.png'), 'png');
  const [up] = await P.upload(ctx);
  assert.equal(up.stage, 'uploaded');
  assert.equal(up.youtube.url, 'https://youtu.be/yt1');
  const res = uploader.uploads[0].resource;
  assert.equal(res.status.privacyStatus, 'private');
  assert.match(res.snippet.description, /Golpo AI\.$/, 'AI disclosure line is appended');
  assert.equal(uploader.thumbs.length, 1);
  assert.deepEqual(ctx.store.get(job.id).history.map((h) => h.to), ['scripted', 'approved', 'rendering', 'rendered', 'uploaded']);
});

async function render(ctx) {
  return (await P.render(ctx)).length;
}

function approvedJob(ctx, scriptWords = 500) {
  const j = ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' } });
  return ctx.store.update(j.id, { stage: 'approved', script: scriptJson({ script: words(scriptWords) }) });
}

test('a 5xx on submit may have started a render, so retry needs --force', async () => {
  const root = tmpDir();
  const golpo = fakeGolpo({ generate: async () => { throw new GolpoError(503, 'busy', '/generate'); } });
  const ctx = makeCtx(root, { golpo });
  const j = approvedJob(ctx);
  await P.render(ctx);
  const f = ctx.store.get(j.id);
  assert.equal(f.stage, 'failed');
  assert.equal(f.golpo.uncertainSubmit, true);
  assert.throws(() => P.retry(ctx, j.id), /may already be rendering/);
  assert.equal(P.retry(ctx, j.id, { force: true }).stage, 'approved');
});

test('a 4xx refusal is safe to retry at once', async () => {
  const ctx = makeCtx(tmpDir(), { golpo: fakeGolpo({ generate: async () => { throw new GolpoError(422, 'bad field', '/generate'); } }) });
  const j = approvedJob(ctx);
  await P.render(ctx);
  assert.equal(P.retry(ctx, j.id).stage, 'approved');
});

test('a crash between submit and answer is flagged, not resubmitted', async () => {
  const golpo = fakeGolpo();
  const ctx = makeCtx(tmpDir(), { golpo });
  const j = approvedJob(ctx);
  ctx.store.update(j.id, { stage: 'rendering', golpo: { submittedAt: 'x' } });
  await P.render(ctx);
  assert.equal(golpo.submitted.length, 0);
  assert.equal(ctx.store.get(j.id).golpo.uncertainSubmit, true);
});

test('a poll timeout resumes the same Golpo job; a Golpo failure starts a new one', async () => {
  const ctx = makeCtx(tmpDir(), { golpo: fakeGolpo({ statuses: ['processing', 'timeout'] }) });
  const j = approvedJob(ctx);
  await P.render(ctx);
  const resumed = P.retry(ctx, j.id);
  assert.equal(resumed.stage, 'rendering');
  assert.equal(resumed.golpo.jobId, 'golpo-1');

  const golpo2 = fakeGolpo();
  ctx.deps.golpo = () => golpo2;
  await P.render(ctx);
  assert.equal(golpo2.submitted.length, 0, 'kept waiting on golpo-1');
  assert.equal(ctx.store.get(j.id).stage, 'rendered');

  const ctx2 = makeCtx(tmpDir(), { golpo: fakeGolpo({ statuses: ['failed'] }) });
  const k = approvedJob(ctx2);
  await P.render(ctx2);
  assert.equal(P.retry(ctx2, k.id).stage, 'approved');
  assert.equal(ctx2.store.get(k.id).golpo, null);
});

test('one script too long for the plan fails alone; the rest render', async () => {
  const golpo = fakeGolpo();
  const ctx = makeCtx(tmpDir(), { golpo });
  const long = approvedJob(ctx, 2000);
  const ok = approvedJob(ctx, 500);
  await P.render(ctx);
  assert.equal(ctx.store.get(long.id).stage, 'failed');
  assert.match(ctx.store.get(long.id).lastError, /longest allowed/);
  assert.equal(ctx.store.get(ok.id).stage, 'rendered');
});

test('render refuses to start when Golpo credits are short', async () => {
  const golpo = fakeGolpo();
  golpo.credits = async () => ({ credits: 100 });
  const ctx = makeCtx(tmpDir(), { golpo });
  const j = approvedJob(ctx);
  await assert.rejects(P.render(ctx), /balance is 100 credits.*need about 480/);
  assert.equal(ctx.store.get(j.id).stage, 'approved');
});

test('render keeps to maxConcurrentRenders', async () => {
  const golpo = fakeGolpo();
  const ctx = makeCtx(tmpDir(), { golpo, cfg: makeCfg(tmpDir(), { golpo: { maxConcurrentRenders: 2 } }) });
  for (let i = 0; i < 3; i++) approvedJob(ctx);
  await P.render(ctx);
  assert.equal(golpo.submitted.length, 2);
  assert.equal(ctx.store.inStage('approved').length, 1);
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
  const ctx = makeCtx(root, { cfg: makeCfg(root, { review: { required: false } }), anthropic: fakeAnthropic([claudeMessage(scriptJson())]) });
  ctx.store.create({ source: { id: 's', title: 't', views: 1, seconds: 60, publishedAt: '2019-01-01', query: 'q' }, research: { score: 1 } });
  const [j] = await P.draft(ctx);
  assert.equal(j.stage, 'approved');
  assert.equal(j.approvedBy, 'auto');
});

test('reject only drops ideas and scripts', () => {
  const ctx = makeCtx(tmpDir());
  const j = approvedJob(ctx);
  assert.throws(() => P.reject(ctx, j.id), /only ideas and scripts/);
  const k = ctx.store.create({});
  assert.equal(P.reject(ctx, k.id, 'off-topic').stage, 'rejected');
});


test('attach takes a hand-rendered video for plans without an API key', async () => {
  const root = tmpDir();
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { uploader });
  const j = approvedJob(ctx);
  const mp4 = path.join(root, 'from-golpo.mp4');
  fs.writeFileSync(mp4, 'mp4');
  assert.throws(() => P.attach(ctx, j.id, path.join(root, 'missing.mp4')), /No file/);
  const a = P.attach(ctx, j.id, mp4);
  assert.equal(a.stage, 'rendered');
  assert.equal(a.video.file, `output/${j.id}/video.mp4`);
  assert.throws(() => P.attach(ctx, j.id, mp4), /is rendered/);
  await P.upload(ctx);
  assert.equal(ctx.store.get(j.id).stage, 'uploaded');
});

test('local render engine: approve skips the Golpo price and length limit', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root, { script: { provider: 'ollama' }, render: { engine: 'local' } });
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ model: 'gemma4:31b', message: { content: JSON.stringify(scriptJson()) }, done_reason: 'stop' }) });
  const ctx = makeCtx(root, { cfg });
  ctx.deps.fetch = () => fetchImpl;
  ctx.deps.anthropic = () => {
    throw new Error('Claude must not be used when script.provider is ollama');
  };
  const idea = ctx.store.create({ stage: 'idea', source: { id: 'abc', title: 'Old hit', views: 2_000_000, seconds: 300, publishedAt: '2019-01-01T00:00:00Z', query: 'q' }, research: { score: 1 } });
  const [job] = await P.draft(ctx, { ids: [idea.id] });
  assert.equal(job.stage, 'scripted');
  assert.equal(job.spend.claudeUsd, 0);
  const file = path.join(root, 'output', job.id, 'script.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('- [ ]', '- [x]'));
  const approved = P.approve(ctx, job.id);
  assert.equal(approved.stage, 'approved');
  assert.match(ctx.logs.at(-1), /local\/render\.py output\//);
  assert.doesNotMatch(ctx.logs.at(-1), /\$/);
});
