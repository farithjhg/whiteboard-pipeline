import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Activity, parseAgentLine, modelStep, addSink, inTask } from '../src/activity.js';
import { Tasks } from '../src/ui/server.js';

const line = (ev) => `@@agent ${JSON.stringify(ev)}`;

test('parseAgentLine reads only whole @@agent lines', () => {
  assert.deepEqual(parseAgentLine(line({ id: 'a', status: 'start' })), { id: 'a', status: 'start' });
  assert.equal(parseAgentLine('@@agent {"id": "a", "sta'), null);
  assert.equal(parseAgentLine('voice 01: 3.1 s'), null);
});

test('a step runs from its start to its end, with how long it took', () => {
  let t = 1000;
  const a = new Activity({ now: () => t });
  a.record({ id: '1', agent: 'art director', model: 'gemma4:31b', what: 'scene 10', status: 'start' }, { taskId: 't1', jobId: 'v1' });
  assert.equal(a.list()[0].status, 'running');
  t = 9000;
  a.record({ id: '1', status: 'done', ms: 8000 }, { taskId: 't1' });
  const [s] = a.list();
  assert.equal(s.status, 'done');
  assert.equal(s.ms, 8000);
  assert.equal(s.agent, 'art director');
  assert.equal(s.jobId, 'v1');
});

test('the same step id in two tasks are two steps; old steps drop off', () => {
  const a = new Activity({ max: 3 });
  a.record({ id: '1', status: 'start', agent: 'x' }, { taskId: 't1' });
  a.record({ id: '1', status: 'start', agent: 'y' }, { taskId: 't2' });
  assert.equal(a.list().length, 2);
  for (let i = 2; i < 6; i++) a.record({ id: String(i), status: 'start' }, { taskId: 't1' });
  assert.equal(a.list().length, 3);
});

test('a task that ends closes the steps its process left running', () => {
  const a = new Activity();
  a.record({ id: '1', status: 'start' }, { taskId: 't1' });
  a.endTask('t1', 'failed');
  assert.equal(a.list()[0].status, 'error');
  assert.equal(a.list()[0].detail, 'stopped');
});

test('a task hands its @@agent lines to the panel, even torn across two reads, and keeps them out of the log', async () => {
  const activity = new Activity();
  const tasks = new Tasks({ activity });
  const full = line({ id: '7', agent: 'narrator', model: 'VoxCPM2', what: 'scene 2', status: 'start' });
  let done;
  const task = tasks.start({ action: 'render', jobId: 'v1', label: 'Render' }, async (append) => {
    append(`voice 01: 3.1 s\n${full.slice(0, 30)}`);
    append(`${full.slice(30)}\n${line({ id: '7', status: 'done', ms: 1200 })}\n`);
    await new Promise((r) => (done = r));
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(task.log, ['voice 01: 3.1 s']);
  const [s] = activity.list();
  assert.deepEqual([s.agent, s.status, s.ms, s.taskId, s.jobId], ['narrator', 'done', 1200, task.id, 'v1']);
  done();
});

test("Node's own model calls are steps too, tagged with the task they run in", async () => {
  const seen = [];
  const stop = addSink((ev) => seen.push(ev));
  try {
    const out = await inTask({ taskId: 't9', jobId: 'v3' }, () => modelStep({ agent: 'proofreader', model: 'gemma4:31b' }, async () => 42));
    assert.equal(out, 42);
    await assert.rejects(modelStep({ agent: 'assistant', model: 'm' }, async () => { throw new Error('Ollama is closed'); }), /closed/);
  } finally {
    stop();
  }
  assert.deepEqual(seen.map((e) => [e.agent ?? '', e.status, e.taskId ?? null]), [
    ['proofreader', 'start', 't9'], ['', 'done', 't9'], ['assistant', 'start', null], ['', 'error', null],
  ]);
  assert.match(seen[3].detail, /closed/);
});
