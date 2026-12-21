import test from 'node:test';
import assert from 'node:assert/strict';
import { keepFindings, applyFixes, proofPrompt } from '../src/proofread.js';
import { checkCommand } from '../src/check.js';

const narration = 'Ajá, compadre, Parale bolas a esto. Omar Geles murió en Valledupar.';

test('proofreader keeps only findings that are in the narration', () => {
  const { issues, say } = keepFindings({
    issues: [
      { quote: 'Parale bolas', kind: 'accent', problem: 'tilde', fix: 'Párele bola' },
      { quote: 'not in the text', kind: 'spelling', problem: 'x', fix: 'y' },
      { quote: 'Omar Geles', kind: 'spelling', problem: 'same', fix: 'Omar Geles' },
      { quote: 'Parale bolas', kind: 'accent', problem: 'again', fix: 'Párele bola' },
    ],
    say: [
      { word: 'Valledupar', as: 'Vayedupar', why: 'll read as l' },
      { word: 'Geles', as: 'Jeles', why: 'g' },
      { word: 'Barranquilla', as: 'Barankiya', why: 'not in the text' },
      { word: 'compadre', as: 'compadre', why: 'no change' },
    ],
  }, narration, { geles: 'Jéles' });
  assert.deepEqual(issues.map((i) => i.quote), ['Parale bolas']);
  assert.deepEqual(say.map((w) => w.word), ['Valledupar']);
});

test('fixes go into the Script section only, where the quote is there once', () => {
  const md = '# T\n\n## Opening\nParale bolas\n\n## Script\nAjá, compadre, Parale bolas a esto. Y otra y otra.\n\n## Description\nParale bolas\n';
  const r = applyFixes(md, [
    { quote: 'Parale bolas', fix: 'Párele bola' },
    { quote: 'otra', fix: 'otra más' },
  ]);
  assert.match(r.md, /## Script\nAjá, compadre, Párele bola a esto\./);
  assert.match(r.md, /## Opening\nParale bolas/);
  assert.match(r.md, /## Description\nParale bolas/);
  assert.deepEqual(r.applied.map((i) => i.quote), ['Parale bolas']);
  assert.deepEqual(r.skipped.map((i) => i.quote), ['otra']);
});

test('the prompt names the language, region and the words the voice already knows', () => {
  const p = proofPrompt({ narration: 'Hola.', cfg: { script: { language: 'Spanish' }, niche: { regionCode: 'CO' } }, known: { Valledupar: 'Vayedupar' } });
  assert.match(p, /Spanish, as spoken in CO/);
  assert.match(p, /already knows how to say: Valledupar/);
});

test('the check runs in the voice Python with the script model', () => {
  const cfg = { render: { clone: { python: '/x/py' } }, script: { ollamaModel: 'gemma4:31b', ollamaUrl: 'http://o' }, paths: { output: '/out' } };
  const [py, args] = checkCommand(cfg, 'v1', { vision: false });
  assert.equal(py, '/x/py');
  assert.ok(args.includes('/out/v1') && args.includes('--no-vision'));
  assert.equal(args[args.indexOf('--model') + 1], 'gemma4:31b');
});

import { termIssues } from '../src/proofread.js';
import { agentLanguage, channelSettings } from '../src/config.js';

test('a channel keeps its deliberate words: a fix that removes one is dropped', () => {
  const found = { issues: [
    { quote: 'Párele bola a esto', kind: 'grammar', problem: 'colloquial', fix: 'Preste atención a esto' },
    { quote: 'se fue pa la casa', kind: 'spelling', problem: 'pa', fix: 'se fue para la casa' },
  ], say: [] };
  const text = 'Ajá, compadre. Párele bola a esto. Y se fue pa la casa.';
  assert.equal(keepFindings(found, text, {}, { keep: ['párele bola'] }).issues.length, 1);
  assert.equal(keepFindings(found, text, {}, { keep: ['párele bola', 'pa'] }).issues.length, 1, '"pa" is in "para", so that fix keeps it');
});

test('terms a channel spells one way are fixed without the model', () => {
  const r = termIssues('We push to Github, then github runs the tests on Kubernetes.', ['GitHub', 'Kubernetes']);
  assert.deepEqual(r.map((i) => [i.quote, i.fix]), [['Github', 'GitHub'], ['github', 'GitHub']]);
});

test('the channel guide, kept words and terms reach the prompt', () => {
  const p = proofPrompt({ narration: 'x', cfg: { script: { language: 'English' }, agents: { proofread: { guide: 'Plain, no hype.', keep: ['LGTM'], terms: ['GitHub'] } } } });
  assert.match(p, /writing guide: Plain, no hype\./);
  assert.match(p, /keep exactly as written: LGTM/);
  assert.match(p, /spelled exactly so: GitHub/);
});

test('the agents take the channel language, words to ignore and loudness', () => {
  const cfg = { render: { clone: { lang: 'es' } }, agents: { check: { loudness: -16, ignore: ['párele'] } }, script: { ollamaModel: 'm', ollamaUrl: 'u' }, paths: { output: '/o' } };
  const [, args] = checkCommand(cfg, 'v1');
  assert.equal(args[args.indexOf('--lang') + 1], 'es');
  assert.equal(args[args.indexOf('--loudness') + 1], '-16');
  assert.equal(args[args.indexOf('--ignore') + 1], 'párele');
  assert.equal(agentLanguage({ agents: { language: 'en' }, render: { clone: { lang: 'es' } } }), 'en');
  assert.equal(agentLanguage({ render: {}, youtube: { defaultLanguage: 'en' } }), 'en');
  const ch = channelSettings({ languageCode: 'en', agents: { check: { loudness: -16 } } });
  assert.equal(ch.agents.check.loudness, -16);
  assert.equal(agentLanguage({ render: {}, ...ch }), 'en', 'languageCode reaches the agents through youtube.defaultLanguage');
});
