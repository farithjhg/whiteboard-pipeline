// wbp studio: board, job pages, activity log and assistant. No framework;
// every piece of text goes in through textContent, never innerHTML.
const view = document.getElementById('view');
let state = null;
let chat = { messages: [], turns: [], focus: '' };

// ---------- helpers ----------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

let toastTimer;
function toast(msg, bad = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `toast${bad ? ' bad' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 7000 : 3500);
}

function confirmBox(title, body, ok) {
  const d = document.getElementById('confirm');
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-body').textContent = body;
  document.getElementById('confirm-ok').textContent = ok;
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }));
}

const ago = (t) => {
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const minutesOf = (words) => (words / 150).toFixed(1);

// ---------- state and actions ----------

async function refresh() {
  state = await api('GET', '/api/state');
  const c = state.config;
  document.getElementById('setup').textContent =
    `${state.channel}: scripts by ${c.scriptModel}, ${c.engine === 'local' ? 'drawn on this Mac' : 'rendered by Golpo'}${c.voice ? `, voice ${c.voice}` : ''}, uploads ${c.privacy}`;
  document.getElementById('busy').hidden = !state.tasks.some((t) => t.status === 'running');
  return state;
}

async function run(action, extra = {}) {
  const task = await api('POST', '/api/run', { action, ...extra });
  toast(`${task.label} started`);
  follow(task.id);
  await refresh();
  return task;
}

// Follow a task to its end, then redraw whatever page is open.
const following = new Set();
function follow(taskId, onLine) {
  if (following.has(taskId) && !onLine) return;
  following.add(taskId);
  const es = new EventSource(`/api/tasks/${taskId}/stream`);
  es.onmessage = async (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'log') onLine?.(ev.line);
    if (ev.type === 'end') {
      es.close();
      following.delete(taskId);
      if (!onLine) {
        const t = state?.tasks.find((x) => x.id === taskId);
        toast(ev.status === 'done' ? `${t?.label ?? 'Task'} finished` : `${t?.label ?? 'Task'} failed: ${ev.error}`, ev.status !== 'done');
      }
      await refresh();
      if (!onLine) route();
    }
  };
  es.onerror = () => es.close();
  return es;
}

async function act(action, extra, btn) {
  if (btn) btn.disabled = true;
  try {
    await run(action, extra);
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------- board ----------

const STAGES = [
  { stage: 'idea', name: 'Ideas', hint: 'Proven topics from research. Write a script for the best one.' },
  { stage: 'scripted', name: 'Scripts to review', hint: 'Read, fix and tick every claim. Only you can approve.' },
  { stage: 'approved', name: 'Approved', hint: 'Render on this Mac, then watch the video.' },
  { stage: 'rendered', name: 'Ready to upload', hint: 'Watched and attached. Upload when you are happy.' },
  { stage: 'uploaded', name: 'On YouTube', hint: 'Uploaded videos and their links.' },
];

function magnet(j) {
  const meta = {
    idea: j.score != null ? `score ${j.score}` : '',
    scripted: j.words ? `${j.words} words, about ${minutesOf(j.words)} min` : '',
    approved: 'waiting to render',
    rendered: 'video attached',
    uploaded: j.url ?? '',
    failed: `${j.failedStage} failed: ${j.lastError ?? ''}`,
    rejected: 'set aside',
  }[j.stage];
  return h('a', { class: `magnet ${j.stage}`, href: `#/job/${j.id}` }, h('span', { class: 't', text: j.title || j.id }), h('span', { class: 'm', text: [meta, ago(j.updatedAt)].filter(Boolean).join(', ') }));
}

function flowArrow() {
  // One hand-drawn marker stroke along the stage headings, ending in an arrowhead.
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'flow');
  svg.setAttribute('viewBox', '0 0 1060 46');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    '<path class="draw" d="M150 27 C 190 20, 215 33, 250 26 S 400 22, 430 27 S 600 31, 650 25 S 820 22, 862 28 S 1010 24, 1046 26"/>' +
    '<path d="M1034 17 L1048 26 L1033 35"/>';
  return svg;
}

function boardView() {
  const by = (s) => state.jobs.filter((j) => j.stage === s);
  const top = h('div', { class: 'job-head' },
    h('div', {}, h('h1', { text: 'Board' }), h('p', { class: 'lede', text: 'Each note is one video, moving left to right. A red magnet means it is waiting for you.' })),
    h('div', { class: 'row' },
      h('button', { class: 'quiet', onclick: () => (location.hash = '#/assistant') }, 'Ask the assistant'),
      h('button', { class: 'primary', disabled: !state.config.youtubeResearch, title: state.config.youtubeResearch ? '' : 'Add YOUTUBE_API_KEY to .env first', onclick: (e) => act('research', {}, e.currentTarget) }, 'Find topics'),
    ),
  );
  const cols = STAGES.map(({ stage, name, hint }) => {
    const jobs = by(stage);
    return h('section', { class: 'col', 'aria-labelledby': `h-${stage}` },
      h('div', { class: 'stage-head' }, h('h2', { id: `h-${stage}` }, name, h('span', { class: 'count', text: jobs.length || '' }))),
      h('p', { class: 'stage-hint', text: hint }),
      jobs.length ? jobs.map(magnet) : h('p', { class: 'empty', text: stage === 'idea' ? 'No ideas yet. Find topics to fill this column.' : 'Nothing here.' }),
    );
  });
  const stuck = by('failed');
  const aside = by('rejected');
  return h('div', {},
    top,
    !state.config.youtubeResearch && h('p', { class: 'note', text: 'Research needs YOUTUBE_API_KEY in .env (main README, Setup step 3). Until then, ideas can only come from elsewhere.' }),
    h('div', { class: 'stages-wrap' }, flowArrow(), h('div', { class: 'stages' }, cols)),
    stuck.length + aside.length > 0 && h('div', { class: 'aside-cols' },
      stuck.length > 0 && h('section', { class: 'col' }, h('h2', { text: 'Needs attention' }), stuck.map(magnet)),
      aside.length > 0 && h('section', { class: 'col' }, h('h2', { text: 'Set aside' }), aside.map(magnet)),
    ),
  );
}

// ---------- job page ----------

function toggleClaim(md, index, checked) {
  let n = -1;
  let inClaims = false;
  return md.split('\n').map((line) => {
    if (/^## /.test(line)) inClaims = /^## Claims to verify\s*$/.test(line);
    if (inClaims && /^\s*-\s*\[( |x|X)\]/.test(line) && ++n === index) return line.replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
    return line;
  }).join('\n');
}

function claimStates(md) {
  const out = [];
  let inClaims = false;
  for (const line of md.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    if (/^## /.test(line)) inClaims = /^## Claims to verify\s*$/.test(line);
    const m = inClaims && /^\s*-\s*\[( |x|X)\]\s*(.*)$/.exec(line);
    if (m) out.push({ done: m[1] !== ' ', text: m[2] });
  }
  return out;
}

function scriptEditor(d) {
  const job = d.job;
  let saved = d.scriptMd;
  const ta = h('textarea', { class: 'editor', spellcheck: 'true', 'aria-label': 'script.md' });
  ta.value = d.scriptMd;
  const claimsList = h('ul', { class: 'claims' });
  const gate = h('p', { class: 'gate' });
  const words = h('span');
  const saveBtn = h('button', { onclick: () => save() }, 'Save');
  const approveBtn = h('button', { class: 'go', onclick: () => approve() }, 'Approve script');

  function paint() {
    const claims = claimStates(ta.value);
    claimsList.replaceChildren(...claims.map((c, i) => h('li', {}, h('label', { class: c.done ? 'done' : 'open' },
      h('input', { type: 'checkbox', checked: c.done, onchange: (e) => { ta.value = toggleClaim(ta.value, i, e.target.checked); paint(); } }),
      h('span', { text: c.text })))));
    if (!claims.length) claimsList.replaceChildren(h('li', { class: 'meta', text: 'No claims listed. Read the script once more before approving.' }));
    const open = claims.filter((c) => !c.done).length;
    gate.className = `gate ${open ? 'blocked' : 'ok'}`;
    gate.textContent = open ? `${open} of ${claims.length} claims still to check. Tick each one after checking it, or delete it with its sentence.` : 'Every claim is ticked.';
    const script = /## Script\s*\n([\s\S]*?)(\n## |$)/.exec(ta.value)?.[1] ?? '';
    const n = script.trim().split(/\s+/).filter(Boolean).length;
    words.textContent = `${n} words, about ${minutesOf(n)} min of narration`;
    const dirty = ta.value !== saved;
    saveBtn.disabled = !dirty;
    saveBtn.textContent = dirty ? 'Save' : 'Saved';
    approveBtn.disabled = open > 0;
  }

  async function save() {
    try {
      const r = await api('PUT', `/api/jobs/${job.id}/script`, { markdown: ta.value });
      saved = r.scriptMd;
      paint();
      toast('Saved to script.md');
      return true;
    } catch (err) {
      toast(err.message, true);
      return false;
    }
  }

  async function approve() {
    if (ta.value !== saved && !(await save())) return;
    act('approve', { id: job.id }, approveBtn);
  }

  ta.addEventListener('input', paint);
  ta.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      save();
    }
  });
  window.onbeforeunload = () => (ta.value !== saved ? true : undefined);
  paint();

  return h('div', { class: 'split' },
    h('div', {}, ta, h('p', { class: 'meta', style: 'margin-top:8px' }, 'This is output/', job.id, '/script.md. Edits here are what gets rendered. ⌘S saves.')),
    h('aside', { class: 'panel', 'aria-label': 'Review' },
      h('h3', { text: 'Claims to check' }),
      claimsList,
      gate,
      h('p', { class: 'meta' }, words),
      h('div', { class: 'row' }, saveBtn, approveBtn),
      h('button', { class: 'quiet danger', onclick: async (e) => { if (await confirmBox('Reject this script?', 'It leaves the board. The file stays in output/ if you change your mind.', 'Reject')) act('reject', { id: job.id }, e.currentTarget); } }, 'Reject'),
      h('button', { class: 'quiet', onclick: () => { chat.focus = job.id; location.hash = '#/assistant'; } }, 'Ask the assistant about these claims'),
    ),
  );
}

function renderSection(d, { canAttach }) {
  const job = d.job;
  const running = state.tasks.find((t) => t.status === 'running' && t.action === 'render');
  const mine = running?.jobId === job.id;
  const L = d.local;
  const bits = [];
  if (mine) {
    const log = h('pre', { class: 'log', 'aria-live': 'polite' });
    follow(running.id, (line) => { log.textContent += `${line}\n`; log.scrollTop = log.scrollHeight; });
    bits.push(h('div', { class: 'row' }, h('h3', { text: 'Rendering on this Mac' }), h('button', { class: 'quiet danger', onclick: async () => { if (await confirmBox('Stop the render?', 'Finished voice and drawings are kept; running it again picks up where it stopped.', 'Stop')) api('POST', `/api/tasks/${running.id}/stop`).catch((e) => toast(e.message, true)); } }, 'Stop')), log);
  }
  if (L?.video && !mine) {
    bits.push(h('video', { controls: true, preload: 'metadata', src: `/files/${job.id}/${L.video}?v=${Date.now()}` }));
    if (canAttach) {
      bits.push(h('p', { class: 'note', text: 'Watch all of it before you use it: check every drawing against what is said, and that nothing on screen is wrong or has stray text.' }));
    }
  }
  const failedScenes = L?.scenes.filter((s) => s.check && !s.check.passed) ?? [];
  const actions = h('div', { class: 'row' });
  if (state.config.engine === 'local' && job.stage === 'approved' && !mine) {
    actions.append(h('button', { class: L?.video ? '' : 'primary', disabled: Boolean(running), title: running ? `A render is running (${running.jobId})` : '', onclick: (e) => act('render', { id: job.id }, e.currentTarget) }, L?.video ? 'Render again' : 'Render video'));
  }
  if (canAttach && L?.video && !mine) {
    actions.append(h('button', { class: 'go', onclick: async (e) => { if (await confirmBox('Use this video?', 'Only if you watched all of it. It becomes the video that gets uploaded.', 'I watched it, use it')) act('attach', { id: job.id }, e.currentTarget); } }, 'Use this video'));
  }
  bits.push(actions);
  if (L?.scenes?.length) {
    bits.push(h('h3', { style: 'margin-top:28px', text: `Scenes${failedScenes.length ? `, ${failedScenes.length} did not pass the check` : ''}` }));
    if (failedScenes.length) bits.push(h('p', { class: 'meta', text: 'To redo one: rewrite its "drawing" in output/' + job.id + '/local/scenes.json with fewer, simpler objects, delete its scene_NN.png and render again. Finished scenes are reused.' }));
    bits.push(h('div', { class: 'scenes' }, L.scenes.map((s) => {
      const c = s.check;
      const verdict = !c ? '' : c.passed ? `Passed on try ${c.attempts}` : `Did not pass: ${c.vision?.problems || c.pixels}`;
      return h('figure', { class: 'scene', style: 'margin:0' },
        s.image ? h('img', { src: `/files/${job.id}/${s.image}?v=${Date.now()}`, alt: s.drawing, loading: 'lazy' }) : h('div', { class: 'empty', text: 'Not drawn yet' }),
        h('figcaption', {}, h('strong', { text: `Scene ${s.n}. ` }), verdict && h('span', { class: `verdict ${c.passed ? 'good' : 'bad'}`, text: verdict }), h('p', { class: 'said', text: `“${s.narration}”` })));
    })));
  }
  return h('section', { style: 'margin-top:28px' }, bits);
}

async function jobView(id) {
  const d = await api('GET', `/api/jobs/${id}`);
  const job = d.job;
  const title = job.script?.title ?? job.source?.title ?? job.id;
  const head = h('div', { class: 'job-head' },
    h('div', {}, h('p', { class: 'crumbs' }, h('a', { href: '#/board', text: 'Board' }), ` / ${job.id}`), h('h1', { text: title }),
      h('p', { class: 'row', style: 'margin-top:8px' }, h('span', { class: `chip ${job.stage}`, text: job.stage }), job.source && h('span', { class: 'meta', text: `Inspired by “${job.source.title}”, ${job.source.views?.toLocaleString()} views` }))),
  );
  const body = [];
  switch (job.stage) {
    case 'idea':
      body.push(h('p', { class: 'lede', text: `The local model writes an original script on this topic. It takes about a minute per minute of video.` }),
        h('div', { class: 'row', style: 'margin-top:16px' },
          h('button', { class: 'primary', onclick: (e) => act('draft', { id: job.id }, e.currentTarget) }, 'Write script'),
          h('button', { class: 'quiet danger', onclick: (e) => act('reject', { id: job.id }, e.currentTarget) }, 'Reject idea')));
      break;
    case 'scripted':
      if (d.parseError) body.push(h('p', { class: 'error', text: `script.md can't be read: ${d.parseError}` }));
      body.push(scriptEditor(d));
      break;
    case 'approved':
      body.push(renderSection(d, { canAttach: true }));
      body.push(h('details', { style: 'margin-top:28px' }, h('summary', { text: 'Approved script' }), h('p', { class: 'readonly', style: 'margin-top:12px', text: job.script?.script ?? '' })));
      break;
    case 'rendered':
      body.push(h('video', { controls: true, preload: 'metadata', src: `/files/${job.id}/video.mp4?v=${Date.now()}` }),
        h('div', { class: 'row', style: 'margin-top:16px' },
          h('button', { class: 'primary', disabled: !state.config.youtubeUpload, title: state.config.youtubeUpload ? '' : 'Add the YouTube OAuth client to .env and run wbp auth-youtube', onclick: async (e) => {
            if (await confirmBox('Upload to YouTube?', `“${title}” goes up as ${state.config.privacy}. You can change that in YouTube Studio afterwards.`, 'Upload')) act('upload', { id: job.id, confirm: true }, e.currentTarget);
          } }, 'Upload to YouTube')),
        !state.config.youtubeUpload && h('p', { class: 'note', style: 'margin-top:12px', text: 'Uploading needs YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in .env, then wbp auth-youtube once in Terminal.' }));
      break;
    case 'uploaded':
      body.push(h('p', {}, 'On YouTube: ', h('a', { href: job.youtube.url, target: '_blank', rel: 'noopener', text: job.youtube.url }), job.youtube.publishAt ? ` (publishes ${new Date(job.youtube.publishAt).toLocaleString()})` : ` (${job.youtube.privacy})`));
      break;
    case 'failed':
      body.push(h('p', { class: 'error', text: `${job.failedStage} failed: ${job.lastError}` }),
        h('div', { class: 'row', style: 'margin-top:16px' }, h('button', { class: 'primary', onclick: (e) => act('retry', { id: job.id }, e.currentTarget) }, 'Retry')));
      break;
    case 'rejected':
      body.push(h('p', { class: 'lede', text: job.rejectReason ? `Rejected: ${job.rejectReason}` : 'Rejected.' }));
      break;
  }
  return h('div', {}, head, body);
}

// ---------- activity ----------

function activityView(selected) {
  const tasks = state.tasks;
  const log = h('pre', { class: 'log', 'aria-live': 'polite' });
  const pick = selected ? tasks.find((t) => t.id === selected) : tasks[0];
  if (pick) {
    log.textContent = '';
    follow(pick.id, (line) => { log.textContent += `${line}\n`; log.scrollTop = log.scrollHeight; });
  }
  return h('div', {},
    h('h1', { text: 'Activity' }),
    h('p', { class: 'lede', text: 'Everything started from this page since wbp ui was opened, newest first.' }),
    tasks.length
      ? h('div', { class: 'tasks' },
          h('ul', { class: 'task-list' }, tasks.map((t) => h('li', {}, h('button', { 'aria-pressed': String(t.id === pick?.id), onclick: () => (location.hash = `#/activity/${t.id}`) },
            h('span', { text: t.label }), h('span', { class: `state ${t.status}`, text: t.status }))))),
          log)
      : h('p', { class: 'empty', style: 'margin-top:20px', text: 'Nothing has run yet. Start from the board or ask the assistant.' }),
  );
}

// ---------- assistant ----------

function assistantView() {
  const turns = h('div', { class: 'turns', 'aria-live': 'polite' });
  const input = h('textarea', { rows: 2, placeholder: 'Ask about a script, a render or what to do next', 'aria-label': 'Message' });
  const send = h('button', { class: 'primary', type: 'submit' }, 'Send');
  const focus = h('select', { 'aria-label': 'Job in focus', onchange: (e) => (chat.focus = e.target.value) },
    h('option', { value: '', text: 'No job in focus' }),
    state.jobs.filter((j) => !['rejected'].includes(j.stage)).map((j) => h('option', { value: j.id, selected: chat.focus === j.id, text: `${j.title.slice(0, 50)} (${j.stage})` })));

  function proposalBox(p) {
    const btn = h('button', { class: 'primary', onclick: async () => {
      if (p.action === 'upload' && !(await confirmBox('Upload to YouTube?', `${p.id} goes up as ${state.config.privacy}.`, 'Upload'))) return;
      if (p.action === 'attach' && !(await confirmBox('Use this video?', 'Only if you watched all of it.', 'I watched it, use it'))) return;
      btn.disabled = true;
      act(p.action, { id: p.id ?? undefined, query: p.query ?? undefined, confirm: p.action === 'upload' ? true : undefined }).finally(() => (btn.textContent = 'Started'));
    } }, p.label);
    return h('div', { class: 'proposal' }, h('div', { class: 'row' }, btn, p.id && h('a', { href: `#/job/${p.id}`, text: 'Open job' })), p.why && h('p', { text: p.why }));
  }

  function paint() {
    turns.replaceChildren(...chat.turns.map((t) => h('div', { class: `turn ${t.role}${t.pending ? ' thinking' : ''}` }, t.text, (t.proposals ?? []).map(proposalBox))));
    if (!chat.turns.length) {
      turns.replaceChildren(h('div', { class: 'starters' }, [
        'What is waiting for me?',
        'Which claims in the script under review need a source?',
        'How did the last render go?',
        'What should I do next?',
      ].map((q) => h('button', { onclick: () => { input.value = q; submit(); } }, q))));
    }
    window.scrollTo({ top: document.body.scrollHeight });
  }

  async function submit(e) {
    e?.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    chat.messages.push({ role: 'user', content: text });
    chat.turns.push({ role: 'user', text });
    const pending = { role: 'assistant', text: `Thinking with ${state.config.scriptModel}…`, pending: true };
    chat.turns.push(pending);
    send.disabled = true;
    paint();
    try {
      const r = await api('POST', '/api/assistant', { messages: chat.messages, focusJob: chat.focus || undefined });
      chat.messages = r.messages;
      Object.assign(pending, { text: r.reply || (r.proposals.length ? 'Here is what I can start for you:' : 'I have no answer for that.'), pending: false, proposals: r.proposals });
    } catch (err) {
      Object.assign(pending, { text: err.message, pending: false });
    }
    send.disabled = false;
    paint();
    input.focus();
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) submit(e);
  });
  paint();
  return h('div', { class: 'chat' },
    h('div', {}, h('h1', { text: 'Assistant' }), h('p', { class: 'lede', text: `Runs on ${state.config.scriptModel} on this Mac. It can read every job, script and render log, and offers actions as buttons. Nothing runs until you click.` })),
    h('div', { class: 'focus' }, h('span', { text: 'Talking about' }), focus, chat.turns.length > 0 && h('button', { class: 'quiet', onclick: () => { chat.messages = []; chat.turns = []; paint(); } }, 'New conversation')),
    turns,
    h('form', { class: 'composer', onsubmit: submit }, input, send),
  );
}

// ---------- voice ----------

// Follow a task's log; onEnd gets "done" or "failed" and the error.
function stream(taskId, onLine, onEnd) {
  const es = new EventSource(`/api/tasks/${taskId}/stream`);
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'log') onLine(ev.line);
    if (ev.type === 'end') {
      es.close();
      onEnd(ev.status, ev.error);
    }
  };
  es.onerror = () => es.close();
}

const MAX_RECORD = 45;
const recorder = { rec: null, stream: null, ctx: null, chunks: [], blob: null, type: '', timer: null, started: 0 };

function stopMic() {
  recorder.stream?.getTracks().forEach((t) => t.stop());
  recorder.ctx?.close().catch(() => {});
  clearInterval(recorder.timer);
  Object.assign(recorder, { rec: null, stream: null, ctx: null, timer: null });
}

async function voiceView() {
  const v = await api('GET', '/api/voice');
  const progress = h('pre', { class: 'log voice-log', hidden: true, 'aria-live': 'polite' });

  async function sendAudio(blob, ext, source) {
    if (blob.size < 2000) return toast('That recording is empty. Check the microphone.', true);
    progress.hidden = false;
    progress.textContent = 'Sending the recording to this Mac…\n';
    try {
      const res = await fetch(`/api/voice/recordings?ext=${encodeURIComponent(ext)}&source=${source}`, { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
      const t = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(t.error || `${res.status} ${res.statusText}`);
      stream(t.id, (line) => { progress.textContent += `${line}\n`; progress.scrollTop = progress.scrollHeight; }, async (status, error) => {
        await refresh();
        if (status === 'done') {
          toast(`Voice ${t.voice} is ready. Check its words, then hear a test.`);
          recorder.blob = null;
          route();
        } else {
          progress.textContent += `\n${error}\n`;
          toast(`Could not prepare the voice: ${error}`, true);
        }
      });
    } catch (err) {
      progress.textContent += `${err.message}\n`;
      toast(err.message, true);
    }
  }

  // ---- record in the browser ----
  const clock = h('span', { class: 'clock', text: '0:00' });
  const level = h('span', { class: 'level' }, h('span', { class: 'fill' }));
  const recBtn = h('button', { class: 'primary rec' }, 'Start recording');
  const playback = h('div', { class: 'take', hidden: true });

  function showTake() {
    if (!recorder.blob) return void (playback.hidden = true);
    const url = URL.createObjectURL(recorder.blob);
    const secs = Math.round((recorder.duration ?? 0));
    playback.hidden = false;
    playback.replaceChildren(
      h('audio', { controls: true, src: url }),
      h('div', { class: 'row' },
        h('button', { class: 'go', onclick: (e) => { e.target.disabled = true; sendAudio(recorder.blob, recorder.type.includes('mp4') ? 'm4a' : 'webm', 'browser'); } }, 'Make a voice from this take'),
        h('button', { class: 'quiet', onclick: () => { recorder.blob = null; showTake(); } }, 'Discard'),
        h('span', { class: 'meta', text: `${secs} s recorded` })),
    );
  }

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast('This browser cannot record. Upload a file instead.', true);
    try {
      // No browser clean-up: noise suppression and auto gain make a cloned voice sound processed.
      recorder.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (err) {
      return toast(`No microphone: ${err.message}. Allow the microphone for this page, or upload a file.`, true);
    }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
    recorder.rec = new MediaRecorder(recorder.stream, type ? { mimeType: type } : {});
    recorder.type = recorder.rec.mimeType || type;
    recorder.chunks = [];
    recorder.rec.ondataavailable = (e) => e.data.size && recorder.chunks.push(e.data);
    recorder.rec.onstop = () => {
      recorder.duration = (Date.now() - recorder.started) / 1000;
      recorder.blob = new Blob(recorder.chunks, { type: recorder.type.split(';')[0] || 'audio/webm' });
      stopMic();
      recBtn.textContent = 'Record again';
      recBtn.classList.remove('live');
      level.firstChild.style.width = '0';
      showTake();
    };
    recorder.ctx = new AudioContext();
    const an = recorder.ctx.createAnalyser();
    an.fftSize = 1024;
    recorder.ctx.createMediaStreamSource(recorder.stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const tick = () => {
      if (!recorder.rec) return;
      an.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const x of buf) peak = Math.max(peak, Math.abs(x));
      level.firstChild.style.width = `${Math.min(100, peak * 140)}%`;
      level.classList.toggle('hot', peak > 0.95);
      requestAnimationFrame(tick);
    };
    recorder.started = Date.now();
    recorder.rec.start(250);
    recBtn.textContent = 'Stop';
    recBtn.classList.add('live');
    playback.hidden = true;
    recorder.timer = setInterval(() => {
      const s = Math.floor((Date.now() - recorder.started) / 1000);
      clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      if (s >= MAX_RECORD) recorder.rec?.stop();
    }, 250);
    tick();
  }
  recBtn.addEventListener('click', () => (recorder.rec ? recorder.rec.stop() : start()));
  showTake();

  // ---- upload a file ----
  const file = h('input', { type: 'file', accept: 'audio/*,.m4a,.mp3,.wav,.aac,.ogg,.opus,.amr,.webm,.3gp', id: 'voice-file', class: 'file', onchange: (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const ext = (f.name.split('.').pop() || 'audio').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'audio';
    sendAudio(f, ext, 'upload');
    e.target.value = '';
  } });

  // ---- the voices made so far ----
  function voiceCard(x) {
    const words = h('textarea', { rows: 4, 'aria-label': `What ${x.name} says` }, x.text);
    const saveWords = h('button', { class: 'quiet', onclick: async () => {
      try {
        await api('PUT', `/api/voice/${x.name}/text`, { text: words.value });
        toast('Words saved');
      } catch (err) { toast(err.message, true); }
    } }, 'Save words');
    const say = h('textarea', { rows: 3, 'aria-label': 'Test sentence' }, x.test?.text ?? v.testText);
    const testLog = h('p', { class: 'meta', 'aria-live': 'polite' });
    const testBtn = h('button', { class: 'primary', onclick: async () => {
      testBtn.disabled = true;
      try {
        if (words.value.trim() !== x.text) await api('PUT', `/api/voice/${x.name}/text`, { text: words.value });
        const t = await api('POST', `/api/voice/${x.name}/test`, { text: say.value });
        testLog.textContent = 'Starting…';
        stream(t.id, (line) => (testLog.textContent = line), async (status, error) => {
          testBtn.disabled = false;
          if (status === 'done') { toast('Test ready. Press play.'); route(); }
          else { testLog.textContent = error; toast(error, true); }
        });
      } catch (err) { testBtn.disabled = false; toast(err.message, true); }
    } }, x.test ? 'Hear it again' : 'Hear a test');
    const useBtn = h('button', { class: 'go', onclick: async () => {
      if (!(await confirmBox(`Narrate with ${x.name}?`, 'New renders on this channel will speak in this voice. Videos already rendered keep theirs.', 'Use this voice'))) return;
      try {
        await api('POST', `/api/voice/${x.name}/use`, {});
        await refresh();
        toast(`New renders will use ${x.name}`);
        route();
      } catch (err) { toast(err.message, true); }
    } }, 'Use for narration');

    return h('article', { class: `voice-card${x.active ? ' active' : ''}` },
      h('div', { class: 'row between' },
        h('h3', { text: x.name }),
        x.active ? h('span', { class: 'chip uploaded', text: 'Narrating new videos' }) : useBtn),
      h('p', { class: 'meta', text: `${x.seconds ?? '?'} s kept${x.source ? `, ${x.source === 'upload' ? 'uploaded file' : 'recorded here'}` : ''}, ${ago(x.createdAt)}` }),
      h('div', { class: 'pair' },
        h('div', {}, h('p', { class: 'label', text: 'Reference' }), h('audio', { controls: true, preload: 'none', src: `/voice-files/${x.name}.wav` })),
        h('div', {}, h('p', { class: 'label', text: 'Test' }), x.test ? h('audio', { controls: true, preload: 'none', src: x.test.url }) : h('p', { class: 'meta', text: 'No test yet' }))),
      h('label', { class: 'label', text: 'What the reference says, word for word' }), words,
      h('div', { class: 'row' }, saveWords, x.fullText && x.fullText !== x.text && h('span', { class: 'meta', text: 'Only the first sentences were kept: 6 to 14 seconds clone best.' })),
      h('label', { class: 'label', text: 'Test sentence' }), say,
      h('div', { class: 'row' }, testBtn, testLog),
    );
  }

  return h('div', { class: 'voice' },
    h('h1', { text: 'Voice' }),
    h('p', { class: 'lede', text: `The narration voice for ${state.channel}. Record yourself here or upload a recording from your phone. This Mac keeps 6 to 14 seconds of clear speech, writes down the words, and learns the voice from them. Nothing leaves this Mac.` }),
    !v.ready && h('p', { class: 'error', text: `The voice tools are not installed: no Python at ${v.python}. Set them up with docs/mac-mini-local.md, "A voice in another language", then reload.` }),
    h('div', { class: 'voice-grid' },
      h('section', { class: 'voice-in' },
        h('h2', { text: 'Record here' }),
        h('p', { class: 'meta', text: 'Read this out loud, with the energy you would use telling it to a friend. Or tell a story of your own; the words are written down for you.' }),
        h('blockquote', { class: 'read-aloud', text: v.paragraph }),
        h('div', { class: 'row' }, recBtn, clock, level),
        h('p', { class: 'meta', text: `Quiet room, mouth a hand's width from the mic. Stops by itself after ${MAX_RECORD} s.` }),
        playback),
      h('section', { class: 'voice-in' },
        h('h2', { text: 'Upload from your phone' }),
        h('p', { class: 'meta', text: 'Record with the phone\'s voice recorder (Voice Memos on iPhone), send it to this Mac with AirDrop, WhatsApp or email, then pick the file. Any common format works: m4a, mp3, wav, ogg, opus.' }),
        h('div', { class: 'row' }, file, h('label', { class: 'button', for: 'voice-file', text: 'Choose a recording' })))),
    progress,
    h('h2', { class: 'voices-head', text: v.voices.length ? 'Voices' : 'No voices yet' }),
    v.voices.length ? h('div', { class: 'voices' }, v.voices.map(voiceCard)) : h('p', { class: 'empty', text: 'Make one above. It shows up here with a test you can listen to before using it.' }),
  );
}

// ---------- routing ----------

async function route() {
  window.onbeforeunload = null;
  if (!location.hash.startsWith('#/voice') && recorder.rec) {
    recorder.rec.stop();
    stopMic();
  }
  const [, page, arg] = location.hash.split('/');
  for (const a of document.querySelectorAll('[data-nav]')) a.toggleAttribute('aria-current', a.dataset.nav === (page || 'board') || (page === 'job' && a.dataset.nav === 'board'));
  document.querySelectorAll('[data-nav][aria-current]').forEach((a) => a.setAttribute('aria-current', 'page'));
  try {
    if (!state) await refresh();
    let node;
    if (page === 'job' && arg) node = await jobView(arg);
    else if (page === 'assistant') node = assistantView();
    else if (page === 'voice') node = await voiceView();
    else if (page === 'activity') node = activityView(arg);
    else node = boardView();
    view.replaceChildren(node);
  } catch (err) {
    view.replaceChildren(h('p', { class: 'error', text: err.message }), h('p', { style: 'margin-top:12px' }, h('a', { href: '#/board', text: 'Back to the board' })));
  }
}

window.addEventListener('hashchange', async () => {
  await refresh().catch(() => {});
  route();
  view.focus({ preventScroll: true });
});
await refresh().catch((err) => toast(err.message, true));
route();
// Pick up stages changed from the CLI in another window.
setInterval(() => {
  if (document.hidden || document.activeElement?.tagName === 'TEXTAREA') return;
  refresh().then(() => { if (!location.hash.startsWith('#/job/') && !location.hash.startsWith('#/assistant') && !location.hash.startsWith('#/activity') && !location.hash.startsWith('#/voice')) route(); }).catch(() => {});
}, 15000);
