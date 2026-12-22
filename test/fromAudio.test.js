import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fromAudio } from '../src/fromAudio.js';
import * as P from '../src/pipeline.js';
import { triage } from '../src/director.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply } from './helpers.js';

const NARRATION = {
  language: 'en', duration: 7.5, text: 'Welcome back to the show.\n\nToday we dive into Kiro Crew.',
  paragraphs: ['Welcome back to the show.', 'Today we dive into Kiro Crew.'],
  words: [{ word: 'Welcome', start: 0, end: 0.4 }],
};

// transcribe.py, faked: writes narration.json where it was asked to.
function fakeWhisper(calls) {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      fs.writeFileSync(args[3], JSON.stringify(NARRATION));
      child.emit('close', 0);
    });
    return child;
  };
}

function setup() {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.render.clone = { python: process.execPath };
  const ollama = fakeOllama([ollamaReply({ title: 'Kiro Crew: AI agents that remember', angle: 'a', description: 'd', tags: ['ai', 'agents'], visual_instructions: 'laptops and robots' })]);
  const ctx = makeCtx(root, { cfg, ollama });
  const mp3 = path.join(root, 'kiro.mp3.mpeg');
  fs.writeFileSync(mp3, Buffer.alloc(2000));
  return { root, cfg, ctx, ollama, mp3 };
}

test('from-audio: the recording is kept, written down, titled and waits for a person', async () => {
  const { cfg, ctx, ollama, mp3 } = setup();
  const calls = [];
  const job = await fromAudio(ctx, mp3, { spawnImpl: fakeWhisper(calls) });
  assert.equal(job.stage, 'scripted', 'never approved on its own');
  const dir = path.join(cfg.paths.output, job.id);
  assert.ok(fs.existsSync(path.join(dir, 'narration.mp3')), '.mpeg is kept as .mp3');
  assert.equal(calls[0][0], process.execPath);
  assert.ok(calls[0][2].endsWith('transcribe.py'));
  assert.equal(job.script.title, 'Kiro Crew: AI agents that remember');
  assert.equal(job.script.script, 'Welcome back to the show.\n\nToday we dive into Kiro Crew.', 'the words are the recording\'s own');
  assert.deepEqual(job.script.claims_to_verify, []);
  assert.equal(job.source.kind, 'audio');
  assert.match(ollama.calls[0].body.messages[1].content, /Welcome back to the show/);
  const md = fs.readFileSync(path.join(dir, 'script.md'), 'utf8');
  assert.match(md, /from the recording kiro\.mp3\.mpeg/);
  assert.equal(P.approve(ctx, job.id).stage, 'approved', 'a person approves it like any script');
});

test('from-audio: your title wins; a failure marks the job failed', async () => {
  const { ctx, mp3 } = setup();
  const job = await fromAudio(ctx, mp3, { title: 'My title', spawnImpl: fakeWhisper([]) });
  assert.equal(job.script.title, 'My title');
  const bad = setup();
  const broken = () => { const c = new EventEmitter(); setImmediate(() => c.emit('close', 1)); return c; };
  await assert.rejects(fromAudio(bad.ctx, bad.mp3, { spawnImpl: broken }), /transcribe\.py exited/);
  assert.equal(bad.ctx.store.all()[0].stage, 'failed');
  await assert.rejects(fromAudio(bad.ctx, path.join(bad.root, 'notes.txt')), /No file/);
});

test('the director never re-speaks a recording', () => {
  const review = { problems: [{ area: 'voice', scene: 1, severity: 'fix', text: 'heard x' }] };
  const manifest = { scenes: [{ n: 1 }] };
  assert.deepEqual(Object.keys(triage(review, manifest).voice), ['1']);
  const t = triage(review, manifest, { recording: true });
  assert.deepEqual(t.voice, {});
  assert.equal(t.left.length, 1, 'left for the person');
});
