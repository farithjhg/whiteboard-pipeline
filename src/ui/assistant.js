// The assistant on the "Assistant" page: the local Ollama model with tools to
// read the pipeline. It never runs an action itself; it proposes one, the page
// shows it as a button, and only the person's click runs it.
import { jobDetail, ACTIONS } from './shared.js';
import { modelStep } from '../activity.js';
import { webSearch, webFetch, searchKey } from '../websearch.js';

const MAX_ROUNDS = 6;
const MAX_HISTORY = 40;

const TOOLS = [
  {
    name: 'list_jobs',
    description: 'Every job in the pipeline with its id, stage, title and any error. Stages: idea, briefed (a fact brief waiting for the person to check), scripted (waiting for review), approved, rendered, uploaded, rejected, failed.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_job',
    description: 'One job: its stage, its fact brief (brief.md) and which facts are still unticked, the full script.md the person edits, which claims are still unticked, and for a local render the drawing prompt and check result of every scene.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Job id, like v20261218-250225' } }, required: ['id'] },
  },
  {
    name: 'read_task_log',
    description: 'Recent actions (research, draft, render, upload...) with their status; with task_id, the last lines of that action\'s log.',
    parameters: { type: 'object', properties: { task_id: { type: 'string' } } },
  },
  {
    name: 'web_search',
    description: 'Search the web for something recent or not in the pipeline: a product, an event, a fact to check. Returns titles, addresses and snippets. Cite the addresses you use.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'web_fetch',
    description: 'Read one web page found with web_search: its title and main text (shortened).',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'propose_action',
    description: 'Offer the person a button that runs one pipeline action. Nothing runs until they click it. Use it when the person asks for an action or it is clearly the next step.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: Object.keys(ACTIONS) },
        id: { type: 'string', description: 'Job id; every action except research and topic needs one' },
        query: { type: 'string', description: 'topic: what the video is about (required); research: a YouTube search phrase instead of the configured ones' },
        why: { type: 'string', description: 'One short sentence shown under the button' },
      },
      required: ['action', 'why'],
    },
  },
];

function systemPrompt(cfg, focusJob) {
  return `You are the studio assistant in "wbp ui", a local app that makes whiteboard explainer videos for one YouTube channel. You run on this Mac.

The pipeline, in order:
1. research ("Find topics"): searches YouTube only, for OLD videos (the channel's "niche" date window) that got very many views, to tell their subject again. It cannot find anything new or recent, and it does not search the web.
1a. topic ("Research a topic on the web", needs query): for a subject the person names, especially a new one (a product launched this month): searches the web, keeps the best pages as the idea's sources (output/<id>/sources/S1.md...) and makes a new idea. The researcher agent then looks for what those pages leave out and searches for it too. The script or brief is then written from those sources.
1b'. gaps ("Fill the gaps", needs id): the researcher reads an idea's sources, says what is missing and searches the web for it. websources ("Find more on the web", needs id and query): adds pages found with the person's own words. Both work for any idea; Wikipedia only suits old, well-known subjects.
${cfg.script.format === 'story' ? `1b. sources: passages the person pastes (Sources box on the idea page) and, if on, the Wikipedia article research found (or the wikipedia action) -> output/<id>/sources/S1.md... The brief takes facts from them first and names the source of each; facts "from the model's memory" still need one found. After adding a source to a briefed job, rebrief writes the brief again (the old one, with its ticks, stays as brief.prev.md).
2. brief: the local model lists the facts it believes are documented -> stage "briefed", output/<id>/brief.md. The person ticks each fact after checking it, adds a source, or deletes it. Only ticked facts reach the story.
3. draft: the local model tells the story in beats (hook, setting, people...), using only ticked facts -> "scripted", output/<id>/script.md. The person edits it and ticks any extra claims.` : `2. draft: the local model writes an original script -> stage "scripted", saved as output/<id>/script.md
3. the person reads and edits the script and ticks every claim "- [x]" after checking it (Script page)`}
4. approve: refuses while any claim is unticked -> "approved"
${cfg.script.format === 'story' ? `4b. sound: the local model plans which licensed music plays under each beat (bed, silence, a motif under or after a beat) from the beats' Sound lines -> output/<id>/sound.json, which the person adjusts by ear on the job page
` : ''}5. render: local/render.py draws, voices and animates it on this Mac (10-40 minutes)
6. the person watches the video, then attach -> "rendered" (unattach puts it back to "approved" to change and render again)
7. upload: to YouTube as ${cfg.youtube.privacyStatus}; refused while any sound in the mix has no licence

Rules:
- Use the tools to look things up; never guess a job id, a stage or what a script says.
- For anything recent or outside the pipeline, use web_search (and web_fetch to read a page) before answering, and give the addresses you used. Never present what you remember as current.
- To make a video about a subject the person names, propose the topic action with that subject as query, never research.
- You cannot run actions. To offer one, call propose_action; the person decides. Say "I've put a button below" rather than claiming it ran.
- Never tick facts or claims, or approve, on the person's behalf, and never suggest skipping the review: YouTube treats unreviewed mass-produced AI video as spam.
- When asked to check claims, say which ones you are confident about and which need a source, and say you can be wrong. Suggest what to search for.
- For a render, read_job shows each scene's check. A scene that never passed is worth a look: suggest rewriting its "drawing" in scenes.json with fewer, simpler objects.
- Never suggest music without a licence, or using the song's own recording or melody.
- Be brief and plain. Short paragraphs, no headings.
Settings: scripts by ${cfg.script.ollamaModel}; rendered on this Mac; voice ${cfg.render.voice ?? 'default'}.${focusJob ? `\nThe person is looking at job ${focusJob}.` : ''}`;
}

async function runTool(app, name, args, proposals, fetchImpl) {
  const store = app.ctx().store;
  switch (name) {
    case 'web_search':
      return (await webSearch({ query: args.query, max: 5, key: searchKey(app.cfg), fetchImpl: app.webFetch ?? globalThis.fetch }))
        .map((r) => ({ ...r, content: r.content.slice(0, 1200) }));
    case 'web_fetch': {
      const page = await webFetch({ url: String(args.url ?? ''), fetchImpl: app.webFetch ?? globalThis.fetch });
      return { title: page.title, content: page.content.slice(0, 12000), ...(page.content.length > 12000 ? { shortened: true } : {}) };
    }
    case 'list_jobs':
      return store.all().map((j) => ({ id: j.id, stage: j.stage, title: j.script?.title ?? j.source?.title, ...(j.stage === 'failed' ? { failedStage: j.failedStage, error: j.lastError } : {}), ...(j.youtube?.url ? { url: j.youtube.url } : {}) }));
    case 'read_job': {
      const d = jobDetail(app.cfg, store.get(String(args.id ?? '')));
      return {
        id: d.job.id,
        stage: d.job.stage,
        inspiredBy: d.job.source?.title,
        briefMd: d.briefMd,
        uncheckedFacts: d.brief ? d.brief.facts.filter((f) => !f.done).map((f) => `${f.id} ${f.text}`) : null,
        scriptMd: d.scriptMd,
        uncheckedClaims: d.parsed?.unchecked ?? null,
        render: d.local && {
          video: Boolean(d.local.video),
          scenes: d.local.scenes.map((s) => ({ n: s.n, drawing: s.drawing, passed: s.check?.passed ?? null, attempts: s.check?.attempts, problem: s.check?.vision?.problems || (s.check && !s.check.passed ? s.check.pixels : undefined) })),
        },
      };
    }
    case 'read_task_log': {
      if (args.task_id) {
        const t = app.tasks.items.get(String(args.task_id));
        if (!t) return { error: 'No such task' };
        return { ...app.tasks.summary(t), log: t.log.slice(-60) };
      }
      return app.tasks.list().slice(0, 10);
    }
    case 'propose_action': {
      const spec = ACTIONS[args.action];
      if (!spec) return { error: `Unknown action ${args.action}` };
      if (spec.needsId && !args.id) return { error: `${args.action} needs a job id` };
      if (spec.needsId) store.get(String(args.id)); // throws for an unknown id
      if (args.action === 'topic' && !String(args.query ?? '').trim()) return { error: 'topic needs query: what the video is about' };
      const p = { action: args.action, id: args.id ?? null, query: args.query ?? null, why: args.why ?? '', label: args.action === 'topic' ? `Research "${String(args.query).slice(0, 60)}"` : `${spec.label}${args.id ? ` ${args.id}` : ''}` };
      proposals.push(p);
      return { shown: true, note: 'The person sees a button for this. It has not run.' };
    }
    default:
      return { error: `No tool ${name}` };
  }
}

export async function assistantTurn({ app, messages, focusJob, fetchImpl = globalThis.fetch }) {
  const { cfg } = app;
  const model = cfg.ui?.assistantModel ?? cfg.script.ollamaModel;
  const url = `${cfg.script.ollamaUrl.replace(/\/$/, '')}/api/chat`;
  // Keep only roles Ollama understands, and the recent part of a long chat.
  const history = messages.filter((m) => ['user', 'assistant', 'tool'].includes(m?.role)).slice(-MAX_HISTORY);
  while (history.length && history[0].role === 'tool') history.shift();
  const proposals = [];
  const added = [];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let res;
    try {
      res = await modelStep({ agent: 'assistant', model, what: round ? 'reading what it looked up' : 'your question' }, () => fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          tools: TOOLS.map((t) => ({ type: 'function', function: t })),
          options: { num_ctx: cfg.script.ollamaNumCtx, temperature: 0.3 },
          messages: [{ role: 'system', content: systemPrompt(cfg, focusJob) }, ...history, ...added],
        }),
      }));
    } catch (err) {
      throw new Error(`Could not reach Ollama at ${cfg.script.ollamaUrl} (${err.message}). Open the Ollama app.`);
    }
    const body = await res.text();
    if (!res.ok) throw new Error(`Ollama answered ${res.status}: ${body.slice(0, 200)}${res.status === 404 ? ` (ollama pull ${model})` : ''}`);
    const msg = JSON.parse(body).message ?? {};
    const calls = msg.tool_calls ?? [];
    added.push({ role: 'assistant', content: msg.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) break;
    for (const call of calls) {
      const name = call.function?.name;
      let args = call.function?.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      let result;
      try {
        result = await runTool(app, name, args, proposals, fetchImpl);
      } catch (err) {
        result = { error: err.message };
      }
      added.push({ role: 'tool', tool_name: name, content: JSON.stringify(result) });
    }
  }
  const last = [...added].reverse().find((m) => m.role === 'assistant' && m.content?.trim());
  return { messages: [...history, ...added], reply: last?.content ?? '', proposals };
}
