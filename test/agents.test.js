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
