import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { briefFromMarkdown, briefToMarkdown, briefProblems, numberFacts } from '../src/brief.js';
import { parseBeats, beatsToMarkdown, fromMarkdown } from '../src/review.js';
import { storyPrompt, arcFor } from '../src/scriptwriter.js';
import { channelSettings, DEFAULTS } from '../src/config.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply, words } from './helpers.js';

const briefJson = (over = {}) => ({
  subject: 'Una canción y su compositor',
  summary: 'Lo que se sabe de la canción.',
  facts: [
    { text: 'El compositor la escribió', confidence: 'high', disputed: false },
    { text: 'Se grabó por primera vez en un año dado', confidence: 'medium', disputed: false, where_to_check: 'créditos del disco' },
    { text: 'Para quién fue escrita', confidence: 'low', disputed: true },
  ],
  open_questions: ['Dónde la escribió'],
  ...over,
});

const storyJson = (over = {}) => ({
  title: 'La historia detrás de la canción',
  angle: 'Cómo nació.',
  beats: [
    { kind: 'hook', facts: ['F1'], picture: 'a man alone at a table with a blank sheet', sound: 'one slow accordion phrase', narration: words(60) },
    { kind: 'setting', facts: ['f2', 'F9'], picture: 'a small town by a river', sound: 'none', narration: words(90) },
    { kind: 'close', facts: [], picture: 'the same table, the sheet now written', sound: 'music fades', narration: words(40) },
  ],
  visual_instructions: 'The composer as a simple figure with a hat.',
  description: 'La historia.',
  tags: ['vallenato'],
  claims_to_verify: [],
  ...over,
});

function storyCtx(root, replies) {
  const cfg = makeCfg(root, { script: { format: 'story', language: 'Spanish' } });
  const ollama = fakeOllama(replies);
  const ctx = makeCtx(root, { cfg, ollama });
  const idea = ctx.store.create({
    source: { id: 'song1', title: 'Una canción, Un Artista - Video Letra', views: 9_000_000, seconds: 240, publishedAt: '2015-01-01T00:00:00Z', query: 'vallenato' },
    research: { score: 2, mode: 'untold' },
  });
  return { ctx, idea, ollama };
}

const tickAll = (file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('- [ ]', '- [x]'));

test('brief.md: facts get ids, sources and notes; added lines get the next id', () => {
  const md = briefToMarkdown({ id: 'v1' }, briefJson());
  assert.match(md, /- \[ \] F2 · Se grabó por primera vez en un año dado \(medium confidence; check: créditos del disco\) — source: $/m);
  assert.match(md, /- \[ \] F3 · Para quién fue escrita \(disputed; low confidence\)/);
  const edited = md.replace('- [ ] F1 · El compositor la escribió — source: ', '- [x] F1 · El compositor la escribió — source: entrevista, 2001').replace('## Open questions', '- [x] Un dato que añadí yo\n\n## Open questions');
  const b = briefFromMarkdown(edited);
  assert.deepEqual(b.facts.map((f) => [f.id, f.done]), [['F1', true], ['F2', false], ['F3', false], ['F4', true]]);
  assert.equal(b.facts[0].source, 'entrevista, 2001');
  assert.deepEqual(b.openQuestions, ['Dónde la escribió']);
  assert.match(numberFacts(edited), /- \[x\] F4 · Un dato que añadí yo/);
  assert.match(briefProblems(b)[0], /2 fact\(s\) not ticked/);
  const ready = briefFromMarkdown(edited.replaceAll('- [ ]', '- [x]'));
  assert.deepEqual(briefProblems(ready), []);
  assert.match(briefProblems(ready, { requireSources: true })[0], /no source.*F2, F3, F4/);
});

test('beats round-trip through script.md; text outside a beat is refused', () => {
  const beats = [
    { kind: 'hook', facts: ['F1'], picture: 'a hat', sound: '', narration: 'Primera frase.' },
    { kind: 'turn', facts: [], picture: 'a river', sound: 'accordion', narration: 'Segunda.\nTercera.' },
  ];
  assert.deepEqual(parseBeats(beatsToMarkdown(beats)), beats);
  assert.equal(parseBeats('Just narration.\n\nNo beats.'), null);
  assert.throws(() => parseBeats('stray\n### Beat 1 · hook\nText'), /before the first "### Beat"/);
  assert.equal(parseBeats('### Beat 1\nFacts: F1, f3\nSolo texto.')[0].facts.join(), 'F1,F3');
});

test('a story: brief, gate, beats from checked facts, fact check at approve', async () => {
  const root = tmpDir();
  const { ctx, idea, ollama } = storyCtx(root, [ollamaReply(briefJson()), ollamaReply(storyJson())]);

  await assert.rejects(P.draft(ctx, { ids: [idea.id] }), /no checked facts yet; run: wbp brief/);
  const [b] = await P.brief(ctx);
  assert.equal(b.stage, 'briefed');
  assert.equal(b.briefMeta.facts, 3);
  assert.equal(ollama.calls[0].body.format.required.includes('facts'), true);
  assert.match(ollama.calls[0].body.messages[1].content, /true story behind it/);
  assert.match(ollama.calls[0].body.messages[1].content, /in Spanish/);

  const briefMd = path.join(root, 'output', idea.id, 'brief.md');
  assert.equal((await P.draft(ctx)).length, 0, 'an unchecked brief is not picked up');
  await assert.rejects(P.draft(ctx, { ids: [idea.id] }), /3 fact\(s\) not ticked/);
  tickAll(briefMd);
  fs.writeFileSync(briefMd, fs.readFileSync(briefMd, 'utf8').replace(/^- \[x\] F3 .*\n/m, ''));

  const [job] = await P.draft(ctx);
  assert.equal(job.stage, 'scripted');
  assert.equal(job.scriptMeta.arc, 'song');
  const prompt = ollama.calls[1].body.messages[1].content;
  assert.match(prompt, /F1: El compositor la escribió/);
  assert.doesNotMatch(prompt, /F3/, 'a deleted fact never reaches the story');
  assert.match(prompt, /Not known; do not claim any of these:\n- Dónde la escribió/);
  assert.match(prompt, /1\. hook: .*\n2\. setting/);
  assert.match(ollama.calls[1].body.messages[0].content, /storyteller/);
  assert.deepEqual(job.script.beats.map((x) => x.facts), [['F1'], ['F2'], []], 'ids are normalised; unknown ones dropped');

  const scriptMd = path.join(root, 'output', idea.id, 'script.md');
  const md = fs.readFileSync(scriptMd, 'utf8');
  assert.match(md, /### Beat 1 · hook\nFacts: F1\nPicture: a man alone/);
  assert.match(md, /## Opening/, 'a song story still gets the opening verse');
  assert.equal(fromMarkdown(md).script.split(/\s+/).length, 190, 'the narration is the beats\' words only');

  fs.writeFileSync(scriptMd, md.replace('Facts: F1', 'Facts: F1, F3'));
  assert.throws(() => P.approve(ctx, job.id), /beat 1 \(hook\) uses F3, which brief.md does not have ticked/);
  fs.writeFileSync(scriptMd, md);
  const approved = P.approve(ctx, job.id);
  assert.equal(approved.script.beats.length, 3);
  assert.deepEqual(ctx.store.get(job.id).history.map((h) => h.to), ['briefed', 'scripted', 'approved']);
});

test('a failed story goes back to its brief, a failed brief back to idea', async () => {
  const root = tmpDir();
  const { ctx, idea } = storyCtx(root, [ollamaReply(briefJson()), ollamaReply({}, { message: { content: 'not json' } })]);
  await P.brief(ctx);
  tickAll(path.join(root, 'output', idea.id, 'brief.md'));
  await P.draft(ctx);
  assert.equal(ctx.store.get(idea.id).failedStage, 'script');
  assert.equal(P.retry(ctx, idea.id).stage, 'briefed');

  const other = storyCtx(tmpDir(), [ollamaReply(briefJson({ facts: [] }))]);
  await P.brief(other.ctx);
  assert.match(other.ctx.store.get(other.idea.id).lastError, /listed no facts/);
  assert.equal(P.retry(other.ctx, other.idea.id).stage, 'idea');
});

test('arcs: song ideas use the song arc, others the default; the prompt carries the length', () => {
  const cfg = makeCfg('/x', { script: { format: 'story' } });
  assert.equal(arcFor({ research: { mode: 'untold' } }, cfg).name, 'song');
  assert.equal(arcFor({ research: {} }, cfg).name, 'story');
  cfg.story.defaultArc = 'missing';
  assert.throws(() => arcFor({}, cfg), /No story arc "missing"/);
  cfg.story.defaultArc = 'person';
  const p = storyPrompt({ idea: {}, brief: { subject: 'S', summary: '', facts: [{ id: 'F1', done: true, text: 't' }], openQuestions: [], notes: '' }, cfg });
  assert.match(p, /1\. hook: a defining moment/);
  assert.match(p, /about 552 words .* Never go over 690 words/);
});

test('channel.json maps onto the settings it names', () => {
  const out = channelSettings({ language: 'Spanish', languageCode: 'es', region: 'CO', audience: 'a', voice: 'cálido', format: 'story', arc: 'person', look: 'color', motifs: ['m'] });
  assert.deepEqual(out, {
    niche: { relevanceLanguage: 'es', regionCode: 'CO' },
    script: { language: 'Spanish', audience: 'a', channelVoice: 'cálido', format: 'story' },
    story: { defaultArc: 'person' },
    render: { look: 'color', motifs: ['m'] },
    youtube: { defaultLanguage: 'es' },
    sources: {},
  });
  assert.equal(DEFAULTS.script.format, 'explainer', 'existing channels keep the explainer flow');
});
