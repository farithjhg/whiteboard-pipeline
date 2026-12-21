// What the models are doing right now, for the activity panel in wbp ui.
//
// A step is one thing one agent asks one model: "art director, gemma4:31b,
// scene 10", "narrator, VoxCPM2, take 2". Steps come from two places:
//   - the Python scripts (render.py, tts_clone.py, review_video.py) print
//     "@@agent {json}" lines (local/agentlog.py) when WBP_ACTIVITY=1, which
//     the UI sets; the task that runs them hands each line to recordLine;
//   - Node's own calls to Ollama (script, brief, proofreader, assistant) go
//     through modelStep.
// Each step is tagged with the task and job it belongs to, through
// AsyncLocalStorage: inside app.tasks.start, every await carries it.
import { AsyncLocalStorage } from 'node:async_hooks';

export const PREFIX = '@@agent ';
const taskScope = new AsyncLocalStorage();
const sinks = new Set();
let seq = 0;

export function inTask(scope, fn) {
  return taskScope.run(scope, fn);
}

// Parse one "@@agent {json}" line; null for anything else or a torn line.
export function parseAgentLine(line) {
  if (typeof line !== 'string' || !line.startsWith(PREFIX)) return null;
  try {
    const ev = JSON.parse(line.slice(PREFIX.length));
    return ev && typeof ev.id === 'string' && typeof ev.status === 'string' ? ev : null;
  } catch {
    return null;
  }
}

function publish(ev) {
  for (const s of sinks) s(ev);
}

// Every activity log in this process hears Node's own model calls.
export function addSink(fn) {
  sinks.add(fn);
  return () => sinks.delete(fn);
}

// Run fn as one step of agent on model, timed and reported start to end.
export async function modelStep({ agent, model, what = '' }, fn) {
  const scope = taskScope.getStore() ?? {};
  const id = `node-${++seq}`;
  const t0 = Date.now();
  publish({ id, agent, model, what: String(what).slice(0, 160), status: 'start', ...scope });
  try {
    const out = await fn();
    publish({ id, status: 'done', ms: Date.now() - t0, ...scope });
    return out;
  } catch (err) {
    publish({ id, status: 'error', ms: Date.now() - t0, detail: String(err.message).slice(0, 200), ...scope });
    throw err;
  }
}

// The last steps, newest last, and who is listening for more.
export class Activity {
  constructor({ max = 300, now = () => Date.now() } = {}) {
    this.max = max;
    this.now = now;
    this.steps = new Map();
    this.listeners = new Set();
  }

  // ev: a start ({id, agent, model, what, status: "start"}) or an end
  // ({id, status: "done"|"error", ms, detail}). scope: {taskId, jobId}.
  record(ev, scope = {}) {
    const key = `${scope.taskId ?? ev.taskId ?? ''}/${ev.id}`;
    let step = this.steps.get(key);
    if (ev.status === 'start' || !step) {
      step = {
        key,
        agent: ev.agent ?? step?.agent ?? 'model',
        model: ev.model ?? step?.model ?? '',
        what: ev.what ?? step?.what ?? '',
        taskId: scope.taskId ?? ev.taskId ?? null,
        jobId: scope.jobId ?? ev.jobId ?? null,
        status: 'running',
        startedAt: this.now() - (ev.status === 'start' ? 0 : ev.ms ?? 0),
        ms: null,
        detail: '',
      };
      this.steps.set(key, step);
      while (this.steps.size > this.max) this.steps.delete(this.steps.keys().next().value);
    }
    if (ev.status === 'done' || ev.status === 'error') {
      step.status = ev.status;
      step.ms = ev.ms ?? this.now() - step.startedAt;
      step.detail = ev.detail ?? '';
    }
    for (const fn of this.listeners) fn(step);
    return step;
  }

  recordLine(line, scope) {
    const ev = parseAgentLine(line);
    return ev ? this.record(ev, scope) : null;
  }

  // A task that ended leaves no step running: its process is gone.
  endTask(taskId, status) {
    for (const s of this.steps.values()) {
      if (s.taskId === taskId && s.status === 'running') {
        s.status = status === 'done' ? 'done' : 'error';
        s.ms = this.now() - s.startedAt;
        s.detail = status === 'done' ? '' : 'stopped';
        for (const fn of this.listeners) fn(s);
      }
    }
  }

  list() {
    return [...this.steps.values()];
  }
}
