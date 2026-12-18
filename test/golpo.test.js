import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTiming, buildPayload, estimateCredits, Golpo, GolpoError } from '../src/golpo.js';
import { makeCfg, scriptJson, words } from './helpers.js';

test('pickTiming picks the shortest allowed length that holds the script', () => {
  assert.equal(pickTiming(3.8, 10), 4);
  assert.equal(pickTiming(4, 10), 4);
  assert.equal(pickTiming(4.1, 10), 8);
  assert.equal(pickTiming(0.2, 10), 0.25);
  assert.throws(() => pickTiming(10.5, 10), /longest allowed here is 10/);
});

test('buildPayload sends the edited script with the engine-specific style field', () => {
  const cfg = makeCfg('/x');
  const job = { script: scriptJson({ script: words(560) }) };
  const p = buildPayload(job, cfg);
  assert.equal(p.custom_script, job.script.script);
  assert.equal(p.timing, '4');
  assert.equal(p.golpo_video_engine, 'golpo_sketch');
  assert.equal(p.sketch_style_variant, 'improved(beta)');
  assert.equal(p.canvas_style_variant, undefined);
  assert.equal(p.pen_animation_style, undefined);
  assert.equal(p.visibility, 'private');

  cfg.golpo.engine = 'golpo_studio';
  cfg.golpo.penAnimationStyle = 'marker';
  const s = buildPayload(job, cfg);
  assert.equal(s.studio_style_variant, 'improved(beta)');
  assert.equal(s.scene_pacing, undefined);
  assert.equal(s.pen_animation_style, 'marker');

  cfg.golpo.engine = 'golpo_nope';
  assert.throws(() => buildPayload(job, cfg), /Unknown golpo.engine/);
});

test('estimateCredits: $2 a minute on API Only, double for Studio', () => {
  const cfg = makeCfg('/x');
  assert.deepEqual(estimateCredits(4, cfg), { credits: 480, usd: 8 });
  cfg.golpo.engine = 'golpo_studio';
  assert.deepEqual(estimateCredits(4, cfg), { credits: 960, usd: 16 });
});

function scripted(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  return { calls, golpo: new Golpo({ apiKey: 'k', baseUrl: 'https://api.example/', fetchImpl, sleep: async () => {} }) };
}

test('generate is never retried, so a 5xx cannot bill a second render', async () => {
  const { calls, golpo } = scripted([{ status: 502, body: { detail: 'bad gateway' } }, { status: 200, body: { job_id: 'j' } }]);
  await assert.rejects(golpo.generate({}), (e) => e instanceof GolpoError && e.status === 502);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example/api/v2/videos/generate');
  assert.equal(calls[0].init.headers['x-api-key'], 'k');
});

test('reads retry 429 and network errors', async () => {
  const { calls, golpo } = scripted([{ status: 429, body: {} }, new TypeError('fetch failed'), { status: 200, body: { status: 'processing' } }]);
  assert.deepEqual(await golpo.status('a/b'), { status: 'processing' });
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /status\/a%2Fb$/);
});

test('waitFor marks a Golpo-side failure so retry starts a new render', async () => {
  const { golpo } = scripted([{ status: 200, body: { status: 'processing' } }, { status: 200, body: { status: 'failed', error: 'tts' } }]);
  await assert.rejects(golpo.waitFor('j', { deadlineMs: 60_000 }), (e) => e.golpoFailed && /tts/.test(e.message));
});

test('generate demands a job id', async () => {
  const { golpo } = scripted([{ status: 200, body: { ok: true } }]);
  await assert.rejects(golpo.generate({}), /no job id/);
});
