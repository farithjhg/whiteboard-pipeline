import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../src/store.js';
import { tmpDir } from './helpers.js';

test('two stores on one folder never overwrite each other', () => {
  const dir = path.join(tmpDir(), 'data');
  const cron = new Store(dir);
  const a = cron.create({ n: 1 });
  const b = cron.create({ n: 2 });
  // A person approves in another process while cron is mid-run.
  const person = new Store(dir);
  person.update(a.id, { stage: 'approved' });
  cron.update(b.id, { stage: 'rendering' });
  const fresh = new Store(dir);
  assert.equal(fresh.get(a.id).stage, 'approved');
  assert.equal(fresh.get(b.id).stage, 'rendering');
  assert.deepEqual(fresh.get(a.id).history.map((h) => h.to), ['approved']);
});

test('update returns a copy, and the run lock is exclusive', () => {
  const store = new Store(path.join(tmpDir(), 'data'));
  const j = store.create({});
  const got = store.update(j.id, { x: 1 });
  got.x = 2;
  assert.equal(store.get(j.id).x, 1);
  const release = store.lock();
  assert.throws(() => store.lock(), /Another run holds/);
  release();
  store.lock()();
});
