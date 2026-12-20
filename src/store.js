// Job state in one JSON file. Every change is written at once (write a temp
// file, then rename), so a crash or a killed cron run never loses a job.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// idea -> [briefed ->] scripted -> approved -> rendered -> uploaded
// "briefed" (a fact brief waiting for a person) is only for script.format "story".
// Any stage can go to failed; ideas, briefs and scripts can go to rejected.
export const STAGES = ['idea', 'briefed', 'scripted', 'approved', 'rendered', 'uploaded', 'rejected', 'failed'];

export class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'state.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.load();
  }

  // Read from disk every time: a cron run or a long render can be running
  // while a person approves scripts from another terminal.
  load() {
    this.state = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { jobs: {} };
    return this.state;
  }

  // Reload, change, save, all under a short lock, so two processes never
  // overwrite each other's changes.
  mutate(fn) {
    const lockFile = `${this.file}.lock`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) fs.rmSync(lockFile, { force: true });
        } catch {}
        if (Date.now() > deadline) throw new Error(`${lockFile} is held by another process; delete it if none is running`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try {
      this.load();
      const out = fn(this.state);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.file);
      return out;
    } finally {
      fs.rmSync(lockFile, { force: true });
    }
  }

  all() {
    return Object.values(this.load().jobs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  inStage(stage) {
    return this.all().filter((j) => j.stage === stage);
  }

  get(id) {
    const job = this.load().jobs[id];
    if (!job) throw new Error(`No job ${id}. Run "wbp status" to see them.`);
    return job;
  }

  create(fields) {
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const id = `v${day}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const job = { id, stage: 'idea', createdAt: now, updatedAt: now, history: [], ...fields };
    this.mutate((st) => {
      st.jobs[id] = job;
    });
    return job;
  }

  update(id, changes, note) {
    return this.mutate((st) => {
      const job = st.jobs[id];
      if (!job) throw new Error(`No job ${id}`);
      const from = job.stage;
      Object.assign(job, changes, { updatedAt: new Date().toISOString() });
      if (changes.stage && changes.stage !== from) {
        job.history.push({ at: job.updatedAt, from, to: changes.stage, ...(note ? { note } : {}) });
      }
      return structuredClone(job);
    });
  }

  fail(id, stage, err) {
    const message = err?.message ?? String(err);
    return this.update(id, { stage: 'failed', failedStage: stage, lastError: message }, message);
  }

  // One run at a time (cron can overlap a slow render). A lock older than
  // six hours is taken to be from a run that died.
  lock() {
    const lockFile = path.join(this.dir, 'run.lock');
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > 6 * 3600_000) fs.rmSync(lockFile);
    } catch {}
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
    } catch {
      throw new Error(`Another run holds ${lockFile}. If none is running, delete it.`);
    }
    return () => fs.rmSync(lockFile, { force: true });
  }
}
