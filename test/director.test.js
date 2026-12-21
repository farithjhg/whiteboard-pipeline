import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { triage, produce } from '../src/director.js';
import { renderCommand } from '../src/renderer.js';
import { makeCfg, tmpDir } from './helpers.js';

const scenes = [{ n: 1, narration: 'a' }, { n: 2, narration: 'b' }, { n: 3, narration: 'c', opening: { song: 's' } }];
const voiceSkip = { area: 'voice', scene: 2, severity: 'fix', text: 'skips "río" (at 0:03)' };
const twice = { area: 'picture', scene: 1, severity: 'fix', text: 'Ana seems drawn 2 times' };
const loud = { area: 'sound', scene: null, severity: 'fix', text: 'at -20 LUFS, 6 dB quieter than -14' };

test('triage: voices to the narrator, drawings to the art director, the rest to the person', () => {
  const t = triage({ problems: [voiceSkip, twice, loud, { area: 'voice', scene: 1, severity: 'listen', text: 'unsure' },
    { area: 'picture', scene: 2, severity: 'look', text: 'the drawing never passed its check: a photo' }] }, { scenes });
  assert.deepEqual(t.voice, { 2: ['skips "río" (at 0:03)'] });
  assert.deepEqual(t.picture, { 1: 'Ana seems drawn 2 times', 2: 'the drawing never passed its check: a photo' });
  assert.deepEqual(t.left, [loud]);
});

test('triage: your own opening recording and the opening board are never redone', () => {
  const t = triage({ problems: [{ area: 'voice', scene: 3, severity: 'fix', text: 'skips "x"' }, { area: 'picture', scene: 3, severity: 'fix', text: 'y' }] }, { scenes }, { ownOpening: true });
  assert.deepEqual(t.voice, {});
  assert.deepEqual(t.picture, {});
  assert.equal(t.left.length, 2);
});

function rendered(root, id = 'v1') {
  const cfg = makeCfg(root);
  const work = path.join(cfg.paths.output, id, 'local');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'video.mp4'), 'x');
  fs.writeFileSync(path.join(work, 'scenes.json'), JSON.stringify({ scenes: scenes.slice(0, 2) }));
  for (const n of [1, 2]) fs.writeFileSync(path.join(work, `scene_0${n}.wav`), 'w');
  return { cfg, work };
}

test('produce sends back what failed, round after round, until the check passes', async () => {
  const { cfg, work } = rendered(tmpDir());
  const reviews = [{ passed: false, problems: [voiceSkip, twice] }, { passed: false, problems: [voiceSkip] }, { passed: true, problems: [] }];
  const renders = [];
  const lines = [];
  const looked = [];
  const r = await produce({
    cfg, id: 'v1', log: (l) => lines.push(l),
    check: async ({ only }) => (looked.push(only), reviews.shift()),
    render: async (opts) => {
      renders.push({ opts, wav2: fs.existsSync(path.join(work, 'scene_02.wav')), retry: JSON.parse(fs.readFileSync(path.join(work, 'scenes.json'))).scenes[1].voice_retry });
      fs.writeFileSync(path.join(work, 'scene_02.wav'), 'new');
    },
  });
  assert.equal(r.passed, true);
  assert.equal(r.rounds, 2);
  assert.deepEqual(renders.map((x) => x.opts), [{ improveNotes: { 1: 'Ana seems drawn 2 times' } }, { improveNotes: {} }]);
  assert.deepEqual(renders.map((x) => [x.wav2, x.retry]), [[false, 1], [false, 2]], 'the voice is deleted and each retry gets new seeds');
  assert.ok(fs.existsSync(path.join(work, 'scene_01.wav')), 'a scene that passed keeps its voice');
  assert.ok(lines.some((l) => /art director, scene 1/.test(l)));
  assert.ok(lines.at(-1).includes('passes after 2 round(s)'));
  assert.deepEqual(looked, [null, [1], []], 'all characters first, then only the redrawn scenes, then none');
});

test('produce stops when only the person can fix what is left, or after its rounds', async () => {
  const { cfg } = rendered(tmpDir());
  let renders = 0;
  const onlyLoud = await produce({ cfg, id: 'v1', log: () => {}, check: async () => ({ passed: false, problems: [loud] }), render: async () => renders++ });
  assert.equal(onlyLoud.passed, false);
  assert.equal(renders, 0, 'nothing to send back: no render');

  const stubborn = await produce({ cfg, id: 'v1', rounds: 2, log: () => {}, check: async () => ({ passed: false, problems: [twice] }), render: async () => renders++ });
  assert.equal(stubborn.passed, false);
  assert.equal(stubborn.rounds, 2);
  assert.equal(renders, 2);
});

test('produce renders first when there is no video yet', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  const work = path.join(cfg.paths.output, 'v2', 'local');
  const calls = [];
  const r = await produce({
    cfg, id: 'v2', log: () => {},
    render: async (opts) => {
      calls.push(opts);
      fs.mkdirSync(work, { recursive: true });
      fs.writeFileSync(path.join(work, 'video.mp4'), 'x');
      fs.writeFileSync(path.join(work, 'scenes.json'), '{"scenes":[]}');
    },
    check: async () => ({ passed: true, problems: [] }),
  });
  assert.deepEqual(calls, [{}]);
  assert.equal(r.passed, true);
});

test('renderCommand passes the director\'s notes to render.py', () => {
  const cfg = makeCfg(tmpDir());
  const args = renderCommand(cfg, 'v1', { improveNotes: { 4: 'Ana seems drawn 2 times' } })[1];
  const i = args.indexOf('--improve-notes');
  assert.ok(i > 0);
  assert.deepEqual(JSON.parse(args[i + 1]), { 4: 'Ana seems drawn 2 times' });
  assert.ok(!renderCommand(cfg, 'v1', { improveNotes: {} })[1].includes('--improve-notes'));
});

test('checkCommand: the director\'s later rounds look only at redrawn scenes', async () => {
  const { checkCommand } = await import('../src/check.js');
  const cfg = makeCfg(tmpDir());
  const tail = (only) => checkCommand(cfg, 'v1', { only })[1].filter((a, i, all) => a === '--only' || all[i - 1] === '--only');
  assert.deepEqual(tail(null), []);
  assert.deepEqual(tail([4, 9]), ['--only', '4', '--only', '9']);
  assert.deepEqual(tail([]), ['--only', '0'], 'none looked at again, every verdict kept');
});

test('renderCommand burns the subtitles under the drawings unless the channel wants a track only', () => {
  const cfg = makeCfg(tmpDir());
  const args = renderCommand(cfg, 'v1')[1];
  assert.equal(args[args.indexOf('--subtitles-band') + 1], '0.16');
  cfg.render.subtitles = 'track';
  assert.ok(!renderCommand(cfg, 'v1')[1].includes('--subtitles-band'));
});
