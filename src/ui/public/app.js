// wbp studio: board, job pages, activity log, command palette and assistant.
// Zero dependencies; every piece of untrusted text goes in through textContent, never innerHTML.
const view = document.getElementById('view');

// The channel this tab shows: the page lives at /c/<channel>/, and every
// address it asks for goes to that channel's App, so two tabs can show two
// channels. Served alone (wbp ui --only), BASE is empty.
const BASE = location.pathname.match(/^\/c\/[^/]+/)?.[0] ?? '';
const CHANNEL = BASE ? decodeURIComponent(BASE.slice(3)) : null;
const at = (u) => (typeof u === 'string' && u.startsWith('/') && !u.startsWith('//') && !u.startsWith(`${BASE}/`) ? BASE + u : u);
const pageFetch = window.fetch.bind(window);
window.fetch = (u, o) => pageFetch(at(u), o);
const PageEventSource = window.EventSource;
window.EventSource = class extends PageEventSource {
  constructor(u, o) { super(at(u), o); }
};
let state = null;
let boardFilter = '';
let chat = { messages: [], turns: [], focus: '' };

// ---------- helpers ----------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : (k === 'src' || k === 'href') ? at(v) : v);
  }
  for (const kid of kids.flat()) {
    if (kid != null && kid !== false) {
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
  }
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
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

// Like confirmBox, with a text box: resolves to the text, or null on Cancel.
function askBox(title, body, placeholder, ok) {
  const d = document.getElementById('ask');
  document.getElementById('ask-title').textContent = title;
  document.getElementById('ask-body').textContent = body;
  document.getElementById('ask-ok').textContent = ok;
  const t = document.getElementById('ask-text');
  t.value = '';
  t.placeholder = placeholder;
  d.showModal();
  t.focus();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? t.value.trim() : null), { once: true }));
}

// ---------- voices ----------

// A <select> of every voice: the channel's, your recordings, the system ones.
// Values: "channel", "clone:<name>", "system:<name>".
function voiceSelect(choices, current) {
  const value = current ? `${current.kind}:${current.name}` : 'channel';
  const opt = (v, text) => h('option', { value: v, text, ...(v === value ? { selected: true } : {}) });
  return h('select', { class: 'voice-select', 'aria-label': 'Narrator' },
    opt('channel', `The channel's voice: ${choices.channel.label}`),
    choices.clones.length > 0 && h('optgroup', { label: 'Your cloned voice' }, choices.clones.map((c) => opt(`clone:${c.name}`, `${c.name}${choices.channel.kind === 'clone' && choices.channel.name === c.name ? ' (the channel\u2019s)' : ''}`))),
    choices.system.length > 0 && h('optgroup', { label: 'System voices' }, choices.system.map((n) => opt(`system:${n}`, n))),
  );
}
const voiceValue = (v) => (v === 'channel' ? null : { kind: v.slice(0, v.indexOf(':')), name: v.slice(v.indexOf(':') + 1) });

// The "New video" dialog: what it is about, and who narrates it.
async function newVideoBox() {
  let choices;
  try {
    choices = await api('GET', '/api/voices');
  } catch (err) {
    return toast(err.message, true);
  }
  const topic = h('textarea', { rows: 3, class: 'ask-text', placeholder: 'e.g. the new AWS Context and how it improves RAG' });
  const voice = voiceSelect(choices, null);
  const d = h('dialog', { class: 'new-video' },
    h('form', { method: 'dialog' },
      h('h2', { text: 'New video' }),
      h('label', { class: 'field' }, h('span', { text: 'What is it about?' }), topic),
      h('p', { class: 'meta', text: 'The researcher finds the official pages first, then what they leave out; the script is written from them, and you check every claim.' }),
      h('label', { class: 'field' }, h('span', { text: 'Narrated by' }), voice),
      h('p', { class: 'meta' }, 'Record or upload your voice on the ', h('a', { href: '#/voice', text: 'Voice page' }), '. You can change the voice later on the video\u2019s page.'),
      h('div', { class: 'row end' },
        h('button', { value: 'cancel', class: 'quiet' }, 'Cancel'),
        h('button', { value: 'ok', class: 'primary' }, 'Research it'))));
  document.body.append(d);
  d.showModal();
  topic.focus();
  d.addEventListener('close', () => {
    const q = topic.value.trim();
    if (d.returnValue === 'ok' && q) run('topic', { query: q, voice: voiceValue(voice.value) }).catch((err) => toast(err.message, true));
    d.remove();
  }, { once: true });
}

// On a video's page: who narrates it, to change before rendering.
function voiceBox(d) {
  const { job } = d;
  const box = h('div', { class: 'voice-box row' }, h('span', { class: 'meta', text: `Narrated by ${d.voice.label}` }));
  if (d.voice.recording || ['rendered', 'uploaded'].includes(job.stage)) return box;
  const change = h('button', { class: 'quiet', onclick: async () => {
    let choices;
    try {
      choices = await api('GET', '/api/voices');
    } catch (err) {
      return toast(err.message, true);
    }
    const sel = voiceSelect(choices, d.voice.chosen);
    const save = h('button', { class: 'primary', onclick: async () => {
      save.disabled = true;
      try {
        await api('PUT', `/api/jobs/${job.id}/voice`, { voice: voiceValue(sel.value) });
        toast(d.local ? 'Voice changed. The next render speaks every scene again; the drawings stay.' : 'Voice changed');
        route();
      } catch (err) {
        toast(err.message, true);
        save.disabled = false;
      }
    } }, 'Use this voice');
    box.replaceChildren(h('span', { class: 'meta', text: 'Narrated by' }), sel, save, h('button', { class: 'quiet', onclick: () => route() }, 'Cancel'));
  } }, 'Change voice');
  box.append(change);
  return box;
}

// extra: more under the picture (a scene's prompt, to read and change it big).
function openLightbox(src, title, caption, extra = null) {
  const d = document.getElementById('lightbox');
  document.getElementById('lightbox-extra').replaceChildren(...(extra ? [extra] : []));
  const img = document.getElementById('lightbox-img');
  img.src = at(src);
  img.alt = title;
  document.getElementById('lightbox-title').textContent = title;
  document.getElementById('lightbox-caption').textContent = caption || '';
  d.showModal();
}

const ago = (t) => {
  if (!t) return '';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const minutesOf = (words) => (words / 150).toFixed(1);

// ---------- state and actions ----------

function renderHeaderMeta() {
  if (!state) return;
  const c = state.config;
  const setup = document.getElementById('setup');
  const pills = [
    channelPicker(),
    h('span', { class: 'meta-pill is-local' }, h('span', { class: 'dot' }), c.scriptModel),
    h('span', { class: 'meta-pill is-local' }, h('span', { class: 'dot' }), 'local render'),
  ];
  if (c.voice) pills.push(h('span', { class: 'meta-pill' }, `voice: ${c.voice}`));
  if (c.privacy) pills.push(h('span', { class: 'meta-pill' }, c.privacy));
  if (state.noChannel) pills.splice(1);
  setup.replaceChildren(...pills);

  const reviewCount = state.jobs.filter((j) => ['briefed', 'scripted', 'failed'].includes(j.stage)).length;
  const reviewBadge = document.getElementById('nav-review');
  reviewBadge.hidden = reviewCount === 0;
  reviewBadge.textContent = String(reviewCount);

  document.getElementById('busy').hidden = !state.tasks.some((t) => t.status === 'running');
}

// ---------- channels ----------

// Every channel this App serves (null: a lone App, wbp ui --only).
let channels = null;
async function loadChannels() {
  try {
    channels = (await api('GET', '/api/channels')).channels;
  } catch {
    channels = null;
  }
  return channels;
}

// The channel in the header: a menu to go to another one, or to manage them.
function channelPicker() {
  if (!channels) return h('span', { class: 'meta-pill' }, h('span', { class: 'dot' }), state.channel ?? '');
  const sel = h('select', { class: 'channel-pick', 'aria-label': 'Channel', title: 'Switch channel' },
    channels.map((c) => h('option', { value: c.id, text: c.name, ...(c.id === CHANNEL ? { selected: true } : {}) })),
    !channels.some((c) => c.id === CHANNEL) && h('option', { value: '', text: 'Pick a channel', selected: true }),
    h('option', { value: '__manage', text: 'Manage channels…' }));
  sel.addEventListener('change', () => {
    if (sel.value === '__manage') { location.hash = '#/channels'; sel.value = CHANNEL ?? ''; return; }
    if (sel.value) location.href = `/c/${encodeURIComponent(sel.value)}/${location.hash.startsWith('#/job') ? '#/board' : location.hash}`;
  });
  return h('span', { class: 'meta-pill channel-pill' }, h('span', { class: 'dot' }), sel);
}

const PROFILE_FIELDS = [
  ['name', 'Name', 'Vallenatos de mi Tierra'],
  ['language', 'Language of the videos', 'Spanish'],
  ['languageCode', 'Language code', 'es'],
  ['region', 'Region (for YouTube research)', 'CO'],
  ['audience', 'Who it is for', 'People who grew up with vallenato and want the stories behind the songs'],
  ['voice', 'How the narration sounds', 'warm, close, like a friend telling a story at a parranda'],
];

// The form for a channel's profile (channel.json): new, or to edit.
function profileForm(c, onSave, onCancel) {
  const p = c?.profile ?? {};
  const input = (k, label, ph) => {
    const el = k === 'audience' || k === 'voice'
      ? h('textarea', { rows: 2, name: k, placeholder: ph }, p[k] ?? '')
      : h('input', { type: 'text', name: k, placeholder: ph, value: p[k] ?? '' });
    return h('label', { class: 'field' }, h('span', { text: label }), el);
  };
  const format = h('select', { name: 'format' }, ['', 'story', 'explainer'].map((v) => h('option', { value: v, text: v || '(default)', ...(p.format === v || (!p.format && !v) ? { selected: true } : {}) })));
  const look = h('select', { name: 'look' }, ['', 'sketch', 'color'].map((v) => h('option', { value: v, text: v || '(default)', ...(p.look === v || (!p.look && !v) ? { selected: true } : {}) })));
  const motifs = h('textarea', { rows: 4, name: 'motifs', placeholder: 'One per line: name: how it looks\ne.g. sombrero vueltiao: the Colombian woven hat, cream with black zigzag bands; never a Mexican sombrero' }, (p.motifs ?? []).join('\n'));
  const dir = !c && h('input', { type: 'text', name: 'dir', placeholder: '~/<name>-channel (default)' });
  const form = h('form', { class: 'channel-form', onsubmit: async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    data.motifs = String(data.motifs ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try { await onSave(data); } catch (err) { toast(err.message, true); btn.disabled = false; }
  } },
    h('div', { class: 'channel-grid' },
      ...PROFILE_FIELDS.map(([k, label, ph]) => input(k, label, ph)),
      h('label', { class: 'field' }, h('span', { text: 'Format' }), format),
      h('label', { class: 'field' }, h('span', { text: 'Drawing look' }), look)),
    h('label', { class: 'field' }, h('span', { text: 'Recurring objects (motifs): how the image model must draw them' }), motifs),
    dir && h('label', { class: 'field' }, h('span', { text: 'Folder' }), dir),
    h('div', { class: 'row end' },
      onCancel && h('button', { type: 'button', class: 'quiet', onclick: onCancel }, 'Cancel'),
      h('button', { type: 'submit', class: 'primary' }, c ? 'Save' : 'Create channel')));
  return form;
}

async function channelsView() {
  await loadChannels();
  const wrap = h('div', { class: 'channels view-enter' });
  if (!channels) {
    wrap.append(h('h1', { text: 'Channels' }), h('p', { class: 'lede', text: 'This App serves one channel only (wbp ui --only). Start it with wbp ui to manage several.' }));
    return wrap;
  }
  const back = () => route();
  const card = (c) => {
    const body = h('div', { class: 'channel-body' },
      h('p', { class: 'meta', text: c.dir }),
      h('p', { class: 'meta', text: [c.language, c.voice && `voice: ${c.voice}`, `${c.videos} video${c.videos === 1 ? '' : 's'}`, c.uploaded && `${c.uploaded} on YouTube`, c.youtube ? 'YouTube keys set' : 'no YouTube keys'].filter(Boolean).join(' · ') }),
      c.running.length > 0 && h('p', { class: 'meta', text: `Working now: ${c.running.join(', ')}` }),
      c.error && h('p', { class: 'check-note', text: c.error }),
      c.profile.audience && h('p', { class: 'said', text: c.profile.audience }));
    const tools = h('div', { class: 'row' },
      c.id !== CHANNEL && h('button', { class: 'primary small', onclick: () => { location.href = `/c/${encodeURIComponent(c.id)}/#/board`; } }, 'Open'),
      h('button', { class: 'quiet small', onclick: () => {
        body.replaceChildren(profileForm(c, async (data) => {
          await api('PUT', `/api/channels/${c.id}`, data);
          toast(`${data.name} saved`);
          if (c.id === CHANNEL) state = null;
          back();
        }, back));
      } }, 'Edit'),
      h('button', { class: 'quiet small danger', disabled: c.running.length > 0, title: c.running.length ? 'Something is running on it' : 'Take it out of the App; its folder stays', onclick: async () => {
        if (!(await confirmBox(`Remove ${c.name} from the App?`, `Its folder stays as it is, with its videos and voices: ${c.dir}. You can add it again with "Add an existing folder".`, 'Remove'))) return;
        try {
          await api('DELETE', `/api/channels/${c.id}`);
          toast(`${c.name} removed from the App; its folder stays`);
          if (c.id === CHANNEL) location.href = '/';
          else back();
        } catch (err) { toast(err.message, true); }
      } }, 'Remove'));
    return h('article', { class: `channel-card${c.id === CHANNEL ? ' active' : ''}` },
      h('div', { class: 'row between' }, h('h3', { text: c.name }), c.id === CHANNEL ? h('span', { class: 'chip uploaded', text: 'This tab' }) : null),
      body, tools);
  };
  const newBox = h('div', { class: 'channel-new' });
  const showNew = () => newBox.replaceChildren(h('h2', { text: 'New channel' }),
    h('p', { class: 'meta', text: 'A folder of its own with channel.json: the Board, Voice, Assistant and Activity of this channel live there. Keys for YouTube and web search go in its .env.' }),
    profileForm(null, async (data) => {
      const c = await api('POST', '/api/channels', data);
      toast(`${c.name} created in ${c.dir}`);
      location.href = `/c/${encodeURIComponent(c.id)}/#/board`;
    }, () => newBox.replaceChildren()));
  const existing = async () => {
    const dir = await askBox('Add an existing folder', 'The folder of a channel made before: it has a wbp.config.json or a channel.json.', '~/my-channel', 'Add');
    if (!dir) return;
    try {
      const c = await api('POST', '/api/channels', { existing: dir });
      toast(`${c.name} added`);
      back();
    } catch (err) { toast(err.message, true); }
  };
  wrap.append(
    h('div', { class: 'row between' },
      h('h1', { text: 'Channels' }),
      h('div', { class: 'row' },
        h('button', { class: 'quiet', onclick: existing }, 'Add an existing folder'),
        h('button', { class: 'primary', onclick: showNew }, 'New channel'))),
    h('p', { class: 'lede', text: 'Each channel has its own videos, voice, keys and settings. Pick one in the menu at the top; each tab stays on its own channel.' }),
    newBox,
    h('div', { class: 'channel-list' }, channels.map(card)),
  );
  if (!channels.length) showNew();
  return wrap;
}

async function refresh() {
  if (channels === null && !refresh.asked) { refresh.asked = true; await loadChannels(); }
  state = await api('GET', '/api/state');
  renderHeaderMeta();
  // A page opened (or reloaded) while something runs on the Mac follows it
  // too: it hears when it ends and shows the result.
  for (const t of state.tasks) if (t.status === 'running') follow(t.id);
  return state;
}

async function run(action, extra = {}) {
  const task = await api('POST', '/api/run', { action, ...extra });
  toast(`${task.label} started`);
  follow(task.id);
  await refresh();
  return task;
}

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

// ---------- command palette (Cmd/Ctrl+K) ----------

const palette = document.getElementById('palette');
const paletteInput = document.getElementById('palette-input');
const paletteList = document.getElementById('palette-list');
let paletteItems = [];
let paletteIndex = 0;

function buildPaletteItems(query) {
  const q = query.trim().toLowerCase();
  const base = [
    { label: 'Go to Board', meta: 'View', run: () => (location.hash = '#/board') },
    { label: 'Go to Voice', meta: 'View', run: () => (location.hash = '#/voice') },
    { label: 'Go to Assistant', meta: 'View', run: () => (location.hash = '#/assistant') },
    { label: 'Go to Activity', meta: 'View', run: () => (location.hash = '#/activity') },
  ];
  if (state?.config?.youtubeResearch) {
    base.push({ label: 'Find new topics', meta: 'Action', run: () => act('research', {}) });
  }
  const jobItems = (state?.jobs ?? []).map((j) => ({
    label: j.title || j.id,
    meta: j.stage,
    run: () => (location.hash = `#/job/${j.id}`),
  }));
  const all = [...base, ...jobItems];
  return q ? all.filter((item) => item.label.toLowerCase().includes(q) || item.meta.toLowerCase().includes(q)) : all;
}

function paintPalette() {
  paletteItems = buildPaletteItems(paletteInput.value);
  if (paletteIndex >= paletteItems.length) paletteIndex = 0;
  if (!paletteItems.length) {
    paletteList.replaceChildren(h('li', { class: 'empty', text: 'No matching videos or commands.' }));
    return;
  }
  paletteList.replaceChildren(...paletteItems.map((item, idx) =>
    h('li', {}, h('button', {
      type: 'button',
      class: `palette-item${idx === paletteIndex ? ' is-active' : ''}`,
      role: 'option',
      'aria-selected': String(idx === paletteIndex),
      onclick: () => {
        palette.close();
        item.run();
      },
    }, h('span', { text: item.label }), h('span', { class: 'p-meta', text: item.meta })))));
}

function openPalette() {
  paletteInput.value = '';
  paletteIndex = 0;
  paintPalette();
  palette.showModal();
  paletteInput.focus();
}

document.getElementById('cmd-open').addEventListener('click', openPalette);
document.getElementById('palette-close').addEventListener('click', () => palette.close());
paletteInput.addEventListener('input', () => { paletteIndex = 0; paintPalette(); });
paletteInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (paletteItems.length) { paletteIndex = (paletteIndex + 1) % paletteItems.length; paintPalette(); }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (paletteItems.length) { paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length; paintPalette(); }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const item = paletteItems[paletteIndex];
    if (item) { palette.close(); item.run(); }
  }
});
palette.addEventListener('click', (e) => { if (e.target === palette) palette.close(); });
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (palette.open) palette.close();
    else openPalette();
  }
});

// ---------- board ----------

const STAGES = [
  { stage: 'idea', name: 'Ideas', hint: 'Proven topics from research. Write a script for the best one.' },
  { stage: 'briefed', name: 'Facts to check', hint: 'Tick every fact after checking it. Only ticked facts reach the story.', story: true },
  { stage: 'scripted', name: 'Scripts to review', hint: 'Read, fix and tick every claim. Only you can approve.' },
  { stage: 'approved', name: 'Approved', hint: 'Render on this Mac, then watch the video.' },
  { stage: 'rendered', name: 'Ready to upload', hint: 'Watched and attached. Upload when you are happy.' },
  { stage: 'uploaded', name: 'On YouTube', hint: 'Uploaded videos and their links.' },
];

// The "Facts to check" column belongs to the story format.
function stages() {
  const story = state?.config.format === 'story' || state?.jobs.some((j) => j.stage === 'briefed');
  return STAGES.filter((st) => !st.story || story)
    .map((st) => (st.stage === 'idea' && state?.config.format === 'story' ? { ...st, hint: 'Proven topics from research. List the facts for the best one.' } : st));
}

function magnet(j, idx = 0) {
  const runningRender = state.tasks.some((t) => t.status === 'running' && t.jobId === j.id);
  const badge = runningRender
    ? 'Rendering…'
    : {
        idea: j.score != null ? `score ${j.score}` : 'Idea',
        briefed: j.facts ? `${j.facts} facts to check` : 'Check facts',
        scripted: j.words ? `${j.words}w · ${minutesOf(j.words)}m` : 'Review',
        approved: 'waiting to render',
        rendered: 'video attached',
        uploaded: 'live',
        failed: `${j.failedStage} failed`,
        rejected: 'set aside',
      }[j.stage];
  const sub = j.stage === 'uploaded' && j.url
    ? j.url.replace('https://', '')
    : j.stage === 'failed'
      ? (j.lastError ?? '').slice(0, 60)
      : ago(j.updatedAt);

  return h('a', {
    class: `magnet ${j.stage}${runningRender ? ' is-running' : ''}`,
    href: `#/job/${j.id}`,
    style: `animation-delay:${Math.min(idx, 6) * 45}ms`,
  },
    h('span', { class: 'open-arrow', 'aria-hidden': 'true', text: '→' }),
    h('span', { class: 't', text: j.title || j.id }),
    j.niche && j.niche !== 'default' && ['idea', 'briefed'].includes(j.stage) && h('span', { class: 'm niche', text: j.niche }),
    j.documented && ['idea', 'briefed'].includes(j.stage) && h('span', { class: 'm niche', title: 'Research found a Wikipedia article about it; it is the first source of the brief', text: 'documented' }),
    h('span', { class: 'm-row' },
      badge && h('span', { class: 'badge', text: badge }),
      sub && h('span', { class: 'm', text: sub }),
    ),
  );
}

function flowArrow() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'flow');
  svg.setAttribute('viewBox', '0 0 1120 44');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p1.setAttribute('class', 'draw');
  p1.setAttribute('d', 'M100 22 C 170 19, 225 24, 290 21 S 445 19, 520 22 S 675 24, 750 21 S 915 19, 990 22 S 1065 20, 1106 21');
  const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p2.setAttribute('d', 'M1094 13 L1108 21 L1093 29');
  svg.append(p1, p2);
  return svg;
}

function boardView() {
  const all = state.jobs;
  const q = boardFilter.trim().toLowerCase();
  const visible = q ? all.filter((j) => (j.title || '').toLowerCase().includes(q) || j.id.toLowerCase().includes(q) || (j.source || '').toLowerCase().includes(q)) : all;
  const by = (s) => visible.filter((j) => j.stage === s);
  const countAll = (s) => all.filter((j) => j.stage === s).length;
  const runningCount = state.tasks.filter((t) => t.status === 'running').length;
  const waitingReview = countAll('scripted') + countAll('briefed');
  const failedCount = countAll('failed');

  const top = h('div', { class: 'board-hero' },
    h('div', {},
      h('h1', { text: 'Board' }),
      h('p', { class: 'lede', text: 'Each note is one video, moving left to right. A red magnet means it is waiting for you.' }),
    ),
    h('div', { class: 'board-actions' },
      h('button', { class: 'quiet', onclick: () => (location.hash = '#/assistant') }, 'Ask the assistant'),
      pickButton('From a recording…', 'audio/*,.mp3,.m4a,.wav,.ogg,.flac,.webm,.mpeg', async (f) => {
        const q = new URLSearchParams({ name: f.name });
        const res = await fetch(`/api/from-audio?${q}`, { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
        toast(`Writing down ${f.name}. Its script shows up in "Scripts to review" in a minute or two.`);
        await refresh();
      }, 'quiet'),
      h('button', {
        class: 'quiet',
        title: 'A video about a subject you name, researched on the web, in the voice you choose',
        onclick: () => newVideoBox(),
      }, 'New video'),
      h('button', {
        class: 'primary',
        title: state.config.youtubeResearch ? 'Old YouTube videos that did very well in this channel\'s niche, to tell their subject again' : 'Add YOUTUBE_API_KEY to .env first',
        disabled: !state.config.youtubeResearch,
        onclick: (e) => act('research', {}, e.currentTarget),
      }, 'Find topics'),
    ),
  );

  const filterInput = h('input', {
    class: 'filter-input',
    type: 'search',
    placeholder: 'Filter videos…',
    'aria-label': 'Filter videos on board',
    value: boardFilter,
    oninput: (e) => {
      boardFilter = e.target.value;
      const pos = e.target.selectionStart;
      route();
      const next = document.querySelector('.filter-input');
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    },
  });

  const statsStrip = h('div', { class: 'stats-strip' },
    waitingReview + failedCount > 0 && h('span', { class: 'stat-pill is-red' }, h('strong', { text: String(waitingReview + failedCount) }), 'needs you'),
    runningCount > 0 && h('span', { class: 'stat-pill is-blue' }, h('strong', { text: String(runningCount) }), 'running'),
    h('span', { class: 'stat-pill is-blue' }, h('strong', { text: String(countAll('approved')) }), 'approved'),
    h('span', { class: 'stat-pill' }, h('strong', { text: String(countAll('rendered')) }), 'ready'),
    h('span', { class: 'stat-pill is-green' }, h('strong', { text: String(countAll('uploaded')) }), 'on YouTube'),
    all.length > 0 && h('div', { class: 'filter-wrap' },
      h('span', { class: 'filter-icon', 'aria-hidden': 'true', text: '⌕' }),
      filterInput,
    ),
  );

  const pipelineTotal = stages().reduce((sum, st) => sum + countAll(st.stage), 0);
  const progressBar = pipelineTotal > 0 && h('div', { class: 'pipeline-bar', 'aria-hidden': 'true' },
    stages().map(({ stage }) => {
      const n = countAll(stage);
      return n ? h('span', { class: `seg-${stage}`, style: `width:${(n / pipelineTotal) * 100}%` }) : null;
    }),
  );

  const cols = stages().map(({ stage, name, hint }) => {
    const jobs = by(stage);
    return h('section', { class: `col stage-${stage}`, 'aria-labelledby': `h-${stage}` },
      h('div', { class: 'stage-head' },
        h('h2', { id: `h-${stage}` },
          h('span', { class: 'stage-dot', 'aria-hidden': 'true' }),
          name,
          h('span', { class: `count${jobs.length ? ' has-items' : ''}`, text: String(jobs.length) }),
        ),
      ),
      h('p', { class: 'stage-hint', text: hint }),
      jobs.length
        ? jobs.map((j, i) => magnet(j, i))
        : h('p', { class: 'empty', text: q ? 'No matching videos.' : stage === 'idea' ? 'No ideas yet. Click "Find topics" to fill this column.' : 'Nothing here yet.' }),
    );
  });

  const stuck = by('failed');
  const aside = by('rejected');

  return h('div', { class: 'view-enter' },
    top,
    statsStrip,
    progressBar,
    !state.config.youtubeResearch && h('div', { class: 'callout', role: 'note' },
      h('span', { class: 'callout-dot', 'aria-hidden': 'true' }),
      h('p', {}, 'Research needs ', h('code', { text: 'YOUTUBE_API_KEY' }), ' in ', h('code', { text: '.env' }), ' (see main README, Setup step 3). Until then, ideas can only come from elsewhere.'),
    ),
    h('div', { class: 'stages-wrap' }, flowArrow(), h('div', { class: 'stages' }, cols)),
    stuck.length + aside.length > 0 && h('div', { class: 'aside-cols' },
      stuck.length > 0 && h('section', { class: 'col' }, h('h2', { text: `Needs attention (${stuck.length})` }), stuck.map((j, i) => magnet(j, i))),
      aside.length > 0 && h('section', { class: 'col' }, h('h2', { text: `Set aside (${aside.length})` }), aside.map((j, i) => magnet(j, i))),
    ),
  );
}

// ---------- job page ----------

const sectionRe = (name) => new RegExp(`^## ${name}\\s*$`);

function toggleClaim(md, index, checked, section = 'Claims to verify') {
  let n = -1;
  let inClaims = false;
  return md.split('\n').map((line) => {
    if (/^## /.test(line)) inClaims = sectionRe(section).test(line);
    if (inClaims && /^\s*-\s*\[( |x|X)\]/.test(line) && ++n === index) return line.replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
    return line;
  }).join('\n');
}

function claimStates(md, section = 'Claims to verify') {
  const out = [];
  let inClaims = false;
  for (const line of md.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    if (/^## /.test(line)) inClaims = sectionRe(section).test(line);
    const m = inClaims && /^\s*-\s*\[( |x|X)\]\s*(.*)$/.exec(line);
    if (m) out.push({ done: m[1] !== ' ', text: m[2] });
  }
  return out;
}

function stageStepper(currentStage) {
  const idx = stages().findIndex((s) => s.stage === currentStage);
  if (idx === -1) return null;
  const kids = [];
  stages().forEach((s, i) => {
    if (i > 0) kids.push(h('span', { class: `step-line${i <= idx ? ' is-done' : ''}`, 'aria-hidden': 'true' }));
    const cls = ['step'];
    if (i < idx) cls.push('is-done');
    else if (i === idx) {
      cls.push('is-current');
      if (currentStage === 'scripted' || currentStage === 'briefed') cls.push('is-review');
    }
    kids.push(h('div', { class: cls.join(' ') },
      h('span', { class: 'step-circle', text: i < idx ? '✓' : String(i + 1) }),
      h('span', { text: s.name }),
    ));
  });
  return h('div', { class: 'stepper', 'aria-label': 'Pipeline progress' }, kids);
}

// The two review gates share one editor: script.md (claims, then approve)
// and brief.md (facts, then write the story).
const REVIEW = {
  script: {
    file: 'script.md', md: (d) => d.scriptMd, field: 'scriptMd', section: 'Claims to verify', put: 'script',
    heading: 'Claims to check', button: 'Approve script', action: 'approve', what: 'claims', minTicked: 0,
    empty: 'No claims listed. Read the script once more before approving.',
    open: (n, all) => `${n} of ${all} claims still to check. Tick each one after verifying it, or delete it with its sentence.`,
    ready: '✓ Every claim is ticked and ready to approve.',
    reject: ['Reject this script?', 'It leaves the board. The file stays in output/ if you change your mind.'],
  },
  brief: {
    file: 'brief.md', md: (d) => d.briefMd, field: 'briefMd', section: 'Facts', put: 'brief',
    heading: 'Facts to check', button: 'Write the story', action: 'draft', what: 'facts', minTicked: 1,
    empty: 'No facts listed. Add what you know as "- [x]" lines under ## Facts.',
    open: (n, all) => `${n} of ${all} facts still to check. Tick each one after checking it (put where under "source:"), or delete the line.`,
    ready: '✓ Every fact is checked. The story will use only these.',
    reject: ['Reject this idea?', 'It leaves the board. brief.md stays in output/ if you change your mind.'],
  },
};

// Spoken words in "## Script": beat headings and their Facts/Picture/Sound lines don't count.
function spokenWords(md) {
  const script = /## Script\s*\n([\s\S]*?)(\n## |$)/.exec(md)?.[1] ?? '';
  return script.split('\n').filter((l) => !/^###\s+Beat\b/i.test(l) && !/^(Facts|Picture|Sound):/i.test(l)).join(' ').trim().split(/\s+/).filter(Boolean).length;
}

function scriptEditor(d, kind = 'script') {
  const R = REVIEW[kind];
  const job = d.job;
  let saved = R.md(d);
  const ta = h('textarea', { class: 'editor', spellcheck: 'true', 'aria-label': R.file });
  ta.value = saved;
  const claimsList = h('ul', { class: 'claims' });
  const gate = h('p', { class: 'gate' });
  const progressFill = h('div', { class: 'progress-fill' });
  const claimRatio = h('span', { class: 'chip' });
  const dirtyPill = h('span', { class: 'dirty-pill is-saved' });
  const words = h('span');
  const saveBtn = h('button', { onclick: () => save() }, 'Save');
  const approveBtn = h('button', { class: 'go', onclick: () => approve() }, R.button);

  function paint() {
    const claims = claimStates(ta.value, R.section);
    claimsList.replaceChildren(...claims.map((c, i) =>
      h('li', {}, h('label', { class: c.done ? 'done' : 'open' },
        h('input', {
          type: 'checkbox',
          checked: c.done,
          onchange: (e) => { ta.value = toggleClaim(ta.value, i, e.target.checked, R.section); paint(); },
        }),
        h('span', { text: c.text })))));
    if (!claims.length) {
      claimsList.replaceChildren(h('li', { class: 'meta', text: R.empty }));
    }
    const open = claims.filter((c) => !c.done).length;
    const done = claims.length - open;
    const blocked = open > 0 || done < R.minTicked;
    const pct = claims.length ? Math.round((done / claims.length) * 100) : 100;
    progressFill.style.width = `${pct}%`;
    progressFill.className = `progress-fill${!blocked ? ' is-ok' : done > 0 ? ' is-mid' : ''}`;
    claimRatio.textContent = `${done}/${claims.length}`;
    claimRatio.className = `chip ${!blocked ? 'uploaded' : 'scripted'}`;

    gate.className = `gate ${blocked ? 'blocked' : 'ok'}`;
    gate.textContent = open ? R.open(open, claims.length) : blocked ? R.empty : R.ready;

    if (kind === 'script') {
      const n = spokenWords(ta.value);
      words.textContent = `${n} words · ~${minutesOf(n)} min narration`;
    }

    const dirty = ta.value !== saved;
    dirtyPill.textContent = dirty ? 'Unsaved edits' : 'Saved';
    dirtyPill.className = `dirty-pill ${dirty ? 'is-dirty' : 'is-saved'}`;
    saveBtn.disabled = !dirty;
    saveBtn.textContent = dirty ? 'Save changes' : 'Save';
    approveBtn.disabled = blocked;
    approveBtn.className = `go${!blocked ? ' ready-glow' : ''}`;
  }

  async function save() {
    try {
      const r = await api('PUT', `/api/jobs/${job.id}/${R.put}`, { markdown: ta.value });
      saved = r[R.field];
      paint();
      toast(`Saved to ${R.file}`);
      return true;
    } catch (err) {
      toast(err.message, true);
      return false;
    }
  }

  async function approve() {
    if (ta.value !== saved && !(await save())) return;
    act(R.action, { id: job.id }, approveBtn);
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
    h('div', { class: 'editor-card' },
      h('div', { class: 'editor-bar' },
        h('span', {}, h('code', { text: `output/${job.id}/${R.file}` }), ' · ⌘S saves'),
        h('div', { class: 'row', style: 'gap:8px' }, words, dirtyPill),
      ),
      ta,
    ),
    h('aside', { class: 'panel', 'aria-label': 'Review' },
      h('div', { class: 'row between' }, h('h3', { text: R.heading }), claimRatio),
      h('div', { class: 'progress-track' }, progressFill),
      claimsList,
      gate,
      h('div', { class: 'panel-actions' }, saveBtn, approveBtn),
      h('div', { class: 'row between', style: 'padding-top:6px;border-top:1px solid var(--line)' },
        h('button', {
          class: 'quiet sm',
          onclick: () => { chat.focus = job.id; location.hash = '#/assistant'; },
        }, 'Ask assistant'),
        h('button', {
          class: 'quiet danger sm',
          onclick: async (e) => {
            if (await confirmBox(R.reject[0], R.reject[1], 'Reject')) {
              act('reject', { id: job.id }, e.currentTarget);
            }
          },
        }, 'Reject'),
      ),
    ),
  );
}

// Who recurs in the drawings and how they look, described once.
function castBox(d, editable) {
  const L = d.local;
  const inScenes = (name) => L.scenes.filter((s) => (s.cast ?? []).includes(name)).map((s) => s.n);
  const fields = L.cast.map((c) => {
    const look = h('textarea', { rows: 2, 'aria-label': `How ${c.name} looks`, disabled: !editable }, c.look);
    const where = inScenes(c.name);
    return { name: c.name, look, el: h('div', { class: 'cast-row' },
      h('strong', { text: c.name }),
      h('span', { class: 'meta', text: where.length ? `Scenes ${where.join(', ')}` : 'In no scene' }),
      look) };
  });
  const save = editable && h('button', { onclick: async () => {
    try {
      const r = await api('PUT', `/api/jobs/${d.job.id}/cast`, { cast: fields.map((f) => ({ name: f.name, look: f.look.value })) });
      toast(r.redrawn ? `Saved. ${r.redrawn} scene(s) will be drawn again on the next render.` : 'Saved');
      route();
    } catch (err) { toast(err.message, true); }
  } }, 'Save characters');
  return h('section', { class: 'opening-box cast-box' },
    h('h3', { text: 'Characters' }),
    h('p', { class: 'meta', text: 'Each one is described once and drawn the same way in every scene. Change a description and the scenes they are in are drawn again.' }),
    fields.map((f) => f.el),
    save && h('div', { class: 'row' }, save));
}

function renderSection(d, { canAttach }) {
  const job = d.job;
  const running = state.tasks.find((t) => t.status === 'running' && (t.action === 'render' || t.action === 'produce'));
  const mine = running?.jobId === job.id;
  const L = d.local;
  const bits = [];

  if (mine) {
    const log = h('pre', { class: 'log', 'aria-live': 'polite' });
    follow(running.id, (line) => { log.textContent += `${line}\n`; log.scrollTop = log.scrollHeight; });
    bits.push(
      h('div', { class: 'console-wrap' },
        h('div', { class: 'console-bar' },
          h('span', { text: `Rendering ${job.id} on this Mac…` }),
          h('button', {
            type: 'button',
            onclick: async () => {
              if (await confirmBox('Stop the render?', 'Finished voice and drawings are kept; running it again picks up where it stopped.', 'Stop')) {
                api('POST', `/api/tasks/${running.id}/stop`).catch((e) => toast(e.message, true));
              }
            },
          }, 'Stop'),
        ),
        log,
      ),
    );
  }

  if (L?.video && !mine) {
    bits.push(
      h('div', { class: 'video-frame' },
        h('video', { controls: true, preload: 'metadata', src: `/files/${job.id}/${L.video}?v=${Date.now()}` }),
      ),
    );
    if (canAttach) {
      bits.push(h('p', { class: 'note', style: 'margin-top:14px', text: 'Watch all of it before you use it: check every drawing against what is said, and verify nothing on screen is wrong or has stray text.' }));
    }
  }

  const failedScenes = L?.scenes.filter((s) => s.image && s.check && !s.check.passed && s.check.source !== 'upload') ?? [];
  const actions = h('div', { class: 'row', style: 'margin-top:16px' });
  if (job.stage === 'approved' && !mine) {
    actions.append(h('button', {
      class: L?.video ? '' : 'primary',
      disabled: Boolean(running),
      title: running ? `A render is running (${running.jobId})` : '',
      onclick: (e) => act('render', { id: job.id }, e.currentTarget),
    }, L?.video ? 'Render again' : 'Render video'));
    actions.append(h('button', {
      class: 'quiet',
      disabled: Boolean(running),
      title: 'The director renders if needed, checks the video, and sends every voice the listener heard wrong and every drawing the reviewer flagged back to its agent, until the check passes (at most 3 rounds). It never uses or uploads the video: you still watch it.',
      onclick: async (e) => {
        if (await confirmBox('Let the director fix it?', 'Render if needed, check, then redo the voices and drawings that fail, and check again: up to 3 rounds. It can take a while; the Models panel shows each step.', 'Start the director')) {
          setModelsOpen(true);
          act('produce', { id: job.id }, e.currentTarget);
        }
      },
    }, 'Fix until it passes'));
  }
  if (state.config.engine === 'local' && job.stage === 'approved' && !mine && L?.scenes?.length) {
    actions.append(h('button', {
      class: 'quiet',
      disabled: Boolean(running),
      title: 'Write a new cast and new drawing descriptions, then redraw every scene. The narration is kept.',
      onclick: async (e) => {
        if (await confirmBox('New characters and drawings?', 'Every scene gets a new description and is drawn again (about half a minute each). The narration is kept.', 'Redraw everything')) {
          act('render', { id: job.id, redraw: true }, e.currentTarget);
        }
      },
    }, 'New characters and drawings'));
  }
  if (canAttach && L?.video && !mine) {
    actions.append(h('button', {
      class: 'go',
      onclick: async (e) => {
        if (await confirmBox('Use this video?', 'Only if you watched all of it. It becomes the video that gets uploaded.', 'I watched it, use it')) {
          act('attach', { id: job.id }, e.currentTarget);
        }
      },
    }, 'Use this video'));
  }
  if (L?.video && !mine) {
    actions.append(h('button', {
      class: 'quiet',
      disabled: Boolean(running),
      title: 'Hear every scene back and compare it with the script, measure the sound, and look at the characters again. A few minutes.',
      onclick: (e) => act('check', { id: job.id }, e.currentTarget),
    }, d.review ? 'Check the video again' : 'Check the video'));
  }
  if (actions.childNodes.length) bits.push(actions);
  if (L?.video && d.review) bits.push(reviewBox(d));

  if (L?.cast?.length) bits.push(castBox(d, !mine && job.stage === 'approved'));
  if (L?.scenes?.length) {
    bits.push(
      h('div', { class: 'scenes-head' },
        h('h3', { text: `Scenes (${L.scenes.length})` }),
        failedScenes.length > 0 && h('div', { class: 'row scenes-head-tools' },
          h('span', { class: 'chip failed', text: `${failedScenes.length} did not pass the check` }),
          job.stage === 'approved' && !running && h('button', {
            class: 'primary small',
            title: 'One render: the art director looks at each of these drawings, rewrites its description and draws it again. The voice and the other scenes are kept.',
            onclick: (e) => improveDialog(job, failedScenes, e.currentTarget),
          }, failedScenes.length > 1 ? `Improve the ${failedScenes.length} that failed` : 'Improve the one that failed')),
      ),
    );
    bits.push(h('p', { class: 'meta', style: 'margin-top:6px', text: 'Improve: the art director looks at the drawing, rewrites its description and draws it again; the voice and the other scenes stay. Say what to change, or leave it to the agent.' }));
    if (job.stage === 'approved' && running) {
      bits.push(h('p', { class: 'meta', style: 'margin-top:6px', text: mine
        ? 'Improve and Replace image come back when this render or the director finishes. The Models panel shows what it is doing.'
        : `Improve and Replace image come back when the render of ${running.jobId} finishes.` }));
    }
    bits.push(h('div', { class: 'scenes' }, L.scenes.map((s) => {
      const c = s.check;
      const verdict = !c ? '' : c.source === 'upload' ? 'Your image' : c.source === 'person' ? '✓ Your choice' : c.passed ? `✓ Try ${c.attempts}` : '✗ Check failed';
      const problem = c && !c.passed && c.source !== 'upload' ? checkProblem(c) : '';
      const editable = job.stage === 'approved' && !running;
      const failed = c && !c.passed && c.source !== 'upload';
      // While a render or the director runs, the buttons stay in view, greyed
      // out, rather than vanish: two renders on the same scenes would collide.
      const busyTools = job.stage === 'approved' && running && s.image && c?.source !== 'upload' && h('div', { class: 'row scene-tools' },
        h('button', { class: 'quiet small', disabled: true, title: mine ? `Wait: ${running.label.split(' v20')[0].toLowerCase()} is working on this video` : `Wait: a render is running (${running.jobId})` },
          s.rewrites ? `Improve again (${s.rewrites})` : 'Improve'));
      const imageTools = editable ? h('div', { class: 'row scene-tools' },
        s.image && c?.source !== 'upload' && h('button', {
          class: `${failed ? 'primary' : 'quiet'} small`,
          title: 'The art director looks at this drawing, rewrites its description and draws it again. The voice and the other scenes are kept.',
          onclick: (e) => improveDialog(job, [s], e.currentTarget),
        }, s.rewrites ? `Improve again (${s.rewrites})` : 'Improve'),
        s.image && failed && h('button', {
          class: 'quiet small',
          title: 'Keep this drawing as it is, although the check failed it. Nothing is drawn again.',
          onclick: (e) => pickTry(job, s, null, e.currentTarget),
        }, 'Accept it'),
        pickButton('Replace image', 'image/*', async (f) => {
          await sendMedia(job.id, 'scene-image', f, s.n);
          toast(`Scene ${s.n} uses your image. Render again to use it.`);
          route();
        }, 'small'),
        c?.source === 'upload' && h('button', { class: 'quiet small', onclick: async () => {
          await dropMedia(job.id, 'scene-image', s.n);
          toast(`Scene ${s.n} will be drawn again on the next render`);
          route();
        } }, 'Draw it instead')) : busyTools;
      const imgUrl = s.image ? `/files/${job.id}/${s.image}?v=${Date.now()}` : null;
      return h('figure', { class: 'scene' },
        imgUrl
          ? h('button', {
              type: 'button',
              class: 'scene-img-btn',
              title: 'Click to enlarge',
              onclick: () => {
                const p = promptBox(job, s, editable && c?.source !== 'upload');
                p.open = true;
                openLightbox(imgUrl, `Scene ${s.n}`, s.narration, p);
              },
            }, h('img', { src: imgUrl, alt: s.drawing, loading: 'lazy' }))
          : h('div', { class: 'empty', text: 'Not drawn yet' }),
        h('figcaption', { class: 'scene-cap' },
          h('div', { class: 'scene-top' },
            h('strong', { text: `Scene ${s.n}` }),
            verdict && h('span', { class: `verdict ${c.passed ? 'good' : 'bad'}`, text: verdict }),
          ),
          problem && h('p', { class: 'check-note', text: problem }),
          h('p', { class: 'said', text: `“${s.narration}”` }),
          promptBox(job, s, editable && c?.source !== 'upload'),
          imageTools,
          editable && c?.source !== 'upload' && triesBox(job, s),
          s.clip && h('div', { class: 'row scene-tools' },
            h('span', { class: 'chip uploaded', text: `♪ Clip ${s.clip.start.toFixed(1)}–${s.clip.end.toFixed(1)} s` }),
            editable && h('button', { class: 'quiet small', onclick: async () => {
              await api('DELETE', `/api/jobs/${job.id}/clips?n=${s.n}`);
              toast(`Clip removed from scene ${s.n}`);
              route();
            } }, 'Remove clip')),
        ),
      );
    })));
  }

  return h('section', {}, bits);
}

// The person's word on a drawing: another of its tries, or the one there.
async function pickTry(job, s, file, btn) {
  btn.disabled = true;
  try {
    await api('PUT', `/api/jobs/${job.id}/scenes/${s.n}/pick`, file ? { file } : {});
    toast(file ? `Scene ${s.n} uses that try. Render again to put it in the video.` : `Scene ${s.n} accepted as it is`);
    route();
  } catch (err) { toast(err.message, true); btn.disabled = false; }
}

function triesBox(job, s) {
  const others = (s.tries ?? []).filter((t) => !t.current);
  if (!others.length) return null;
  return h('details', { class: 'prompt-box' },
    h('summary', { class: 'meta', text: `Other tries (${others.length})` }),
    h('div', { class: 'tries' }, others.map((t) => h('button', {
      type: 'button',
      title: t.why ? `Use this one. The check said: ${t.why}` : 'Use this one',
      onclick: (e) => pickTry(job, s, t.file, e.currentTarget),
    }, h('img', { src: `/files/${job.id}/local/${t.file}`, alt: t.why || `Another try of scene ${s.n}`, loading: 'lazy' })))));
}

// What the check found wrong with a drawing, in a sentence.
function checkProblem(c) {
  const p = c.vision?.problems?.trim();
  if (p) return p;
  if (/edges are not white/.test(c.pixels ?? '')) return 'The drawing runs off the edges: there is not enough white around it.';
  return c.pixels ? `The picture failed the pixel check (${c.pixels}).` : 'The drawing did not pass the check.';
}

// Improve one scene or several in one render. Each row shows the drawing,
// what the check found and a note; an empty note leaves it to the art
// director, who starts from what the check found.
function improveDialog(job, scenes, btn) {
  const rows = scenes.map((s) => {
    const c = s.check;
    const failed = c && !c.passed && c.source !== 'upload';
    const note = h('textarea', { rows: 2, class: 'improve-note',
      placeholder: failed ? 'Optional. Empty: the art director fixes what the check found.' : 'What should change? e.g. fewer people; draw it from the side; no table' });
    const row = h('div', { class: 'improve-row' },
      s.image ? h('img', { src: `/files/${job.id}/${s.image}?v=${Date.now()}`, alt: s.drawing }) : h('div', { class: 'empty', text: 'Not drawn yet' }),
      h('div', { class: 'improve-body' },
        h('strong', { text: `Scene ${s.n}` }),
        failed && h('p', { class: 'check-note', text: checkProblem(c) }),
        h('p', { class: 'meta improve-now', text: `Drawn from: ${s.drawing}` }),
        note));
    return { s, note, row };
  });
  const many = scenes.length > 1;
  const d = h('dialog', { class: 'improve-dialog' },
    h('form', { method: 'dialog' },
      h('h2', { text: many ? `Improve scenes ${scenes.map((s) => s.n).join(', ').replace(/, (\d+)$/, ' and $1')}` : `Improve scene ${scenes[0].n}` }),
      h('p', { class: 'meta', text: `The art director looks at ${many ? 'each drawing' : 'the drawing'}, rewrites its description and draws it again, in one render. The voice and the other scenes stay as they are.` }),
      h('div', { class: 'improve-rows' }, rows.map((r) => r.row)),
      h('div', { class: 'row end' },
        h('button', { value: 'cancel', class: 'quiet' }, 'Cancel'),
        h('button', { value: 'ok', class: 'primary' }, many ? `Improve ${scenes.length} scenes` : 'Improve'))));
  document.body.append(d);
  d.showModal();
  rows[0]?.note.focus();
  d.addEventListener('close', () => {
    if (d.returnValue === 'ok') {
      const improveNotes = Object.fromEntries(rows.map((r) => [r.s.n, r.note.value.trim()]));
      act('render', many ? { id: job.id, improveNotes } : { id: job.id, improve: scenes[0].n, note: rows[0].note.value.trim() }, btn);
    }
    d.remove();
  }, { once: true });
}

// What the image model is asked to draw for a scene: seen by anyone, written
// by the person while the script is approved. Saving sets the old picture
// aside; "Save and draw" draws the new words right away (only this scene: the
// voice and the other drawings are kept). The characters' looks and the style
// are added to these words on their own.
function promptBox(job, s, editable) {
  const who = (s.cast ?? []).length ? `Plus the looks of ${s.cast.join(', ')} (Characters) and the channel's style.` : "Plus the channel's style.";
  const box = h('textarea', { rows: 4, 'aria-label': `What to draw in scene ${s.n}`, disabled: !editable }, s.drawing ?? '');
  const save = async (draw, btn) => {
    btn.disabled = true;
    try {
      const r = await api('PUT', `/api/jobs/${job.id}/scenes/${s.n}/drawing`, { drawing: box.value });
      const lb = document.getElementById('lightbox');
      if (lb.open) lb.close();
      if (draw && r.redraw) await run('render', { id: job.id });
      toast(!r.redraw ? 'No change' : draw ? `Drawing scene ${s.n} from your words` : `Saved. Scene ${s.n} is drawn again on the next render.`);
      route();
    } catch (err) { toast(err.message, true); btn.disabled = false; }
  };
  return h('details', { class: 'prompt-box' },
    h('summary', { class: 'meta', text: s.hand ? 'Prompt (written by you)' : 'Prompt' }),
    box,
    h('p', { class: 'meta', text: who }),
    (s.fixes ?? []).length > 0 && h('div', { class: 'prompt-fixes' },
      h('p', { class: 'meta', text: 'Added by the agents after failed tries:' }),
      h('ul', {}, s.fixes.map((f) => h('li', { text: f })))),
    editable && h('div', { class: 'row scene-tools' },
      h('button', { type: 'button', class: 'small', title: 'Saves the words and draws only this scene now', onclick: (e) => save(true, e.currentTarget) }, 'Save and draw'),
      h('button', { type: 'button', class: 'quiet small', title: 'Saves the words; the next render draws them', onclick: (e) => save(false, e.currentTarget) }, 'Save')));
}

// The approved script stays editable until the video is used. Saving runs the
// same checks as approving, then the proofreader reads it; the next render
// redoes only the scenes whose words changed.
function approvedScriptEditor(d) {
  const job = d.job;
  let saved = d.scriptMd ?? '';
  const rendering = state.tasks.some((t) => t.status === 'running' && t.action === 'render' && t.jobId === job.id);
  const ta = h('textarea', { class: 'editor', spellcheck: 'true', 'aria-label': 'script.md', disabled: rendering });
  ta.value = saved;
  const saveBtn = h('button', { class: 'primary', disabled: true }, 'Save and proofread');
  ta.addEventListener('input', () => { saveBtn.disabled = ta.value === saved; });
  saveBtn.onclick = async (e) => {
    try {
      const r = await api('PUT', `/api/jobs/${job.id}/script`, { markdown: ta.value });
      saved = r.scriptMd;
      saveBtn.disabled = true;
      toast('Saved. The proofreader is reading it; render again to redo the scenes that changed.');
      act('proofread', { id: job.id }, e.currentTarget);
    } catch (err) {
      toast(err.message, true);
    }
  };
  return h('details', { class: 'script-edit' },
    h('summary', { style: 'cursor:pointer;font-weight:600;color:var(--ink-soft)', text: 'Edit the script' }),
    h('p', { class: 'meta', style: 'margin-top:10px', text: rendering
      ? 'A render of this video is running; stop it to change the script.'
      : 'Change the words, keep every claim ticked. Only the scenes whose words change get a new voice and drawing.' }),
    ta,
    h('div', { class: 'row' }, saveBtn),
  );
}

async function jobView(id) {
  const d = await api('GET', `/api/jobs/${id}`);
  const job = d.job;
  const title = job.script?.title ?? job.source?.title ?? job.id;
  const head = h('div', { class: 'job-head' },
    h('div', {},
      h('p', { class: 'crumbs' }, h('a', { href: '#/board', text: '← Board' }), '/', job.id),
      h('h1', { text: title }),
      h('p', { class: 'row', style: 'margin-top:10px' },
        h('span', { class: `chip ${job.stage}`, text: job.stage }),
        voiceBox(d),
        job.source && h('span', { class: 'meta', text: job.source.kind === 'audio' ? `From the recording “${job.source.file}”` : job.source.kind === 'web' ? `Researched on the web: “${job.source.title}” · ${(d.sources ?? []).length} pages kept as sources` : `Inspired by “${job.source.title}” · ${job.source.views?.toLocaleString()} views` }),
      ),
    ),
  );

  const body = [];
  const stepper = stageStepper(job.stage);
  if (stepper) body.push(stepper);

  switch (job.stage) {
    case 'idea':
      body.push(
        h('div', { class: 'idea-card' },
          h('div', { class: 'idea-metrics' },
            job.research?.score != null && job.source?.kind !== 'web' && h('span', { class: 'stat-pill is-blue' }, 'score', h('strong', { text: String(job.research.score) })),
            job.source?.views != null && h('span', { class: 'stat-pill' }, h('strong', { text: job.source.views.toLocaleString() }), 'past views'),
          ),
          h('p', { class: 'lede', style: 'margin:0', text: state.config.format === 'story'
            ? `Your model (${state.config.scriptModel}) first lists what it believes is documented about this story, for you to check. The story is written only from the facts you tick.`
            : job.source?.kind === 'web'
              ? `Your model (${state.config.scriptModel}) writes the script from the pages below, not from memory, and lists every fact it states as a claim for you to check. Look the pages over first: delete one that is off topic, or add one you trust. Expect about a minute per minute of video.`
              : `Your model (${state.config.scriptModel}) writes an original script inspired by this topic. Expect about a minute per minute of video.` }),
          h('div', { class: 'row' },
            state.config.format === 'story'
              ? h('button', { class: 'primary', onclick: (e) => act('brief', { id: job.id }, e.currentTarget) }, 'Write fact brief')
              : h('button', { class: 'primary', onclick: (e) => act('draft', { id: job.id }, e.currentTarget) }, 'Write script'),
            h('button', { class: 'quiet danger', onclick: (e) => act('reject', { id: job.id }, e.currentTarget) }, 'Reject idea'),
          ),
        ),
      );
      body.push(sourcesBox(d));
      break;
    case 'briefed':
      if (d.parseError) body.push(h('p', { class: 'error', style: 'margin-bottom:16px', text: `brief.md can't be read: ${d.parseError}` }));
      else body.push(scriptEditor(d, 'brief'));
      body.push(sourcesBox(d));
      break;
    case 'scripted':
      if (d.parseError) body.push(h('p', { class: 'error', style: 'margin-bottom:16px', text: `script.md can't be read: ${d.parseError}` }));
      body.push(scriptEditor(d));
      body.push(proofBox(d));
      break;
    case 'approved':
      if (d.parsed && 'opening' in d.parsed) body.push(openingBox(d));
      body.push(proofBox(d));
      if (d.sound) body.push(soundBox(d));
      body.push(musicBox(d));
      body.push(clipBox(d));
      body.push(renderSection(d, { canAttach: true }));
      body.push(approvedScriptEditor(d));
      break;
    case 'rendered':
      body.push(
        h('div', { class: 'video-frame' },
          h('video', { controls: true, preload: 'metadata', src: `/files/${job.id}/video.mp4?v=${Date.now()}` }),
        ),
        d.rightsProblems?.length > 0 && h('div', { class: 'error', style: 'margin-top:18px' },
          h('p', { text: 'Not uploaded until every sound in the mix has a licence:' }),
          h('ul', {}, d.rightsProblems.map((p) => h('li', { text: p }))),
          h('p', { class: 'meta', text: 'Library tracks: wbp music licence <file> --licence \u201c\u2026\u201d --source \u201c\u2026\u201d. This video\u2019s own uploads: the licence boxes below. Or \u201cChange and render again\u201d to take the sound out.' })),
        d.rightsProblems?.length > 0 && rightsList(d),
        h('div', { class: 'row', style: 'margin-top:18px' },
          h('button', {
            class: 'primary',
            disabled: !state.config.youtubeUpload || d.rightsProblems?.length > 0,
            title: state.config.youtubeUpload ? '' : 'Add the YouTube OAuth client to .env and run wbp auth-youtube',
            onclick: async (e) => {
              if (await confirmBox('Upload to YouTube?', `“${title}” goes up as ${state.config.privacy}. You can change that in YouTube Studio afterwards.`, 'Upload')) {
                act('upload', { id: job.id, confirm: true }, e.currentTarget);
              }
            },
          }, 'Upload to YouTube'),
          h('button', { class: 'quiet', title: 'Back to approved: change the music, a picture or the opening, then render again', onclick: (e) => act('unattach', { id: job.id }, e.currentTarget) }, 'Change and render again'),
        ),
        !state.config.youtubeUpload && h('p', { class: 'note', style: 'margin-top:12px', text: 'Uploading needs YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in .env, then wbp auth-youtube once in Terminal.' }),
      );
      break;
    case 'uploaded':
      body.push(
        h('div', { class: 'live-card' },
          h('span', { class: 'chip uploaded', style: 'justify-self:start', text: 'Live on YouTube' }),
          h('p', {}, h('a', { href: job.youtube.url, target: '_blank', rel: 'noopener', style: 'font-weight:700;font-size:1.05rem', text: job.youtube.url })),
          h('p', { class: 'meta', text: job.youtube.publishAt ? `Scheduled to publish ${new Date(job.youtube.publishAt).toLocaleString()}` : `Visibility: ${job.youtube.privacy}` }),
        ),
      );
      break;
    case 'failed':
      body.push(
        h('p', { class: 'error', text: `${job.failedStage} failed: ${job.lastError}` }),
        h('div', { class: 'row', style: 'margin-top:16px' },
          h('button', { class: 'primary', onclick: (e) => act('retry', { id: job.id }, e.currentTarget) }, 'Retry'),
        ),
      );
      break;
    case 'rejected':
      body.push(h('p', { class: 'lede', text: job.rejectReason ? `Rejected: ${job.rejectReason}` : 'Rejected.' }));
      break;
  }
  return h('div', { class: 'view-enter' }, head, body);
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
  const copyBtn = h('button', {
    type: 'button',
    onclick: () => navigator.clipboard?.writeText(log.textContent).then(() => toast('Log copied'), () => toast('Could not copy log', true)),
  }, 'Copy log');

  return h('div', { class: 'view-enter' },
    h('h1', { text: 'Activity' }),
    h('p', { class: 'lede', text: 'Everything started from wbp studio, newest first. Work goes on when you close this page; a render goes on even when the App restarts.' }),
    pick?.status === 'interrupted' && h('div', { class: 'box', style: 'margin:12px 0' },
      h('p', { style: 'margin:0 0 8px', text: `${pick.label} was cut off: ${pick.error ?? 'the App stopped while it ran'}.${pick.action === 'render' || pick.action === 'produce' ? ' A render picks up from the scenes it had finished.' : ''}` }),
      pick.params?.action && h('button', { class: 'primary', onclick: (e) => act(pick.params.action, pick.params, e.currentTarget) }, 'Run again')),
    tasks.length
      ? h('div', { class: 'tasks' },
          h('ul', { class: 'task-list' }, tasks.map((t) =>
            h('li', {}, h('button', {
              class: 'task-card',
              'aria-pressed': String(t.id === pick?.id),
              onclick: () => (location.hash = `#/activity/${t.id}`),
            },
              h('div', { class: 'task-card-top' },
                h('span', { class: 'task-title', text: t.label }),
                h('span', { class: `state ${t.status}`, text: t.status }),
              ),
              h('span', { class: 'task-sub', text: t.lastLine || ago(t.startedAt) }),
            )))),
          h('div', { class: 'console-wrap' },
            h('div', { class: 'console-bar' },
              h('span', { text: pick ? `${pick.label} · ${pick.status}` : 'Output' }),
              copyBtn,
            ),
            log,
          ),
        )
      : h('p', { class: 'empty', style: 'margin-top:22px', text: 'Nothing has run yet. Start from the board or ask the assistant.' }),
  );
}

// ---------- assistant ----------

const STARTERS = [
  { title: 'What is waiting for me?', desc: 'Review open scripts and failed jobs' },
  { title: 'Check claims needing a source', desc: 'Audit facts in the current draft' },
  { title: 'How did the last render go?', desc: 'Summarize logs and flagged scenes' },
  { title: 'What should I do next?', desc: 'Recommend the highest-impact step' },
];

function assistantView() {
  const turns = h('div', { class: 'turns', 'aria-live': 'polite' });
  const input = h('textarea', { rows: 2, placeholder: 'Ask about a script, a render, or what to do next…', 'aria-label': 'Message' });
  const send = h('button', { class: 'primary', type: 'submit' }, 'Send');
  const focus = h('select', { 'aria-label': 'Job in focus', onchange: (e) => (chat.focus = e.target.value) },
    h('option', { value: '', text: 'No job in focus' }),
    state.jobs.filter((j) => j.stage !== 'rejected').map((j) =>
      h('option', { value: j.id, selected: chat.focus === j.id, text: `${(j.title || j.id).slice(0, 50)} (${j.stage})` })));

  function proposalBox(p) {
    const btn = h('button', {
      class: 'primary',
      onclick: async () => {
        if (p.action === 'upload' && !(await confirmBox('Upload to YouTube?', `${p.id} goes up as ${state.config.privacy}.`, 'Upload'))) return;
        if (p.action === 'attach' && !(await confirmBox('Use this video?', 'Only if you watched all of it.', 'I watched it, use it'))) return;
        btn.disabled = true;
        act(p.action, { id: p.id ?? undefined, query: p.query ?? undefined, confirm: p.action === 'upload' ? true : undefined })
          .finally(() => (btn.textContent = 'Started'));
      },
    }, p.label);
    return h('div', { class: 'proposal' },
      h('div', { class: 'row' }, btn, p.id && h('a', { href: `#/job/${p.id}`, text: 'Open job →' })),
      p.why && h('p', { text: p.why }),
    );
  }

  function paint() {
    if (!chat.turns.length) {
      turns.replaceChildren(
        h('div', { class: 'starter-grid' },
          STARTERS.map((s) =>
            h('button', {
              type: 'button',
              class: 'starter-card',
              onclick: () => { input.value = s.title; submit(); },
            }, h('strong', { text: s.title }), h('span', { text: s.desc })))),
      );
      return;
    }
    turns.replaceChildren(...chat.turns.map((t) => {
      if (t.pending) {
        return h('div', { class: 'turn assistant thinking' },
          h('span', { class: 'typing-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
          h('span', { text: t.text }),
        );
      }
      return h('div', { class: `turn ${t.role}` }, t.text, (t.proposals ?? []).map(proposalBox));
    }));
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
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

  return h('div', { class: 'chat view-enter' },
    h('div', {},
      h('h1', { text: 'Assistant' }),
      h('p', { class: 'lede', text: `Runs locally on ${state.config.scriptModel}. Reads every job, script, and render log, and only proposes actions as buttons — nothing runs until you click.` }),
    ),
    h('div', { class: 'focus-bar' },
      h('span', { text: 'Talking about' }),
      focus,
      chat.turns.length > 0 && h('button', {
        class: 'quiet sm',
        style: 'margin-left:auto',
        onclick: () => { chat.messages = []; chat.turns = []; paint(); },
      }, 'New conversation'),
    ),
    turns,
    h('form', { class: 'composer', onsubmit: submit }, input, send),
  );
}

// ---------- the cue sheet: which music plays under each beat ----------

function rightsForm(d, file) {
  const r = d.rights?.[file] ?? {};
  const input = (name, label, value, ph) => h('label', { class: 'clip-field' }, h('span', { text: label }), h('input', { name, value: value ?? '', placeholder: ph, 'aria-label': label }));
  const form = h('form', { class: 'rights-form' },
    h('div', { class: 'row' },
      input('licence', 'Licence', r.licence, 'own recording · YouTube Audio Library · bought from …'),
      input('source', 'Where it came from', r.source, 'recorded by …, 2026 · a URL'),
      input('credit', 'Credit in the description', r.credit, 'optional')),
    h('div', { class: 'row' },
      h('button', { type: 'submit', class: r.licence ? '' : 'primary' }, r.licence ? 'Save licence' : 'Add licence'),
      h('span', { class: r.licence ? 'chip uploaded' : 'chip failed', text: r.licence ? 'Licensed' : 'No licence: it blocks the upload' })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      await api('PUT', `/api/jobs/${d.job.id}/rights`, { file, licence: f.get('licence'), source: f.get('source'), credit: f.get('credit') });
      toast('Licence saved');
      route();
    } catch (err) {
      toast(err.message, true);
    }
  });
  return form;
}

// Licence boxes for this video's own files, on the rendered page.
function rightsList(d) {
  const files = [d.media?.music && 'music.m4a', ...(d.media?.sources ?? []).map((x) => `uploads/${x.id}.m4a`)].filter(Boolean);
  if (!files.length) return null;
  return h('section', { class: 'opening-box' }, h('h2', { text: 'Licences of this video\u2019s uploads' }),
    files.map((f) => h('div', {}, h('p', { class: 'label', text: f === 'music.m4a' ? 'Background music' : (d.media.sources.find((x) => f.includes(x.id))?.name ?? f) }), rightsForm(d, f))));
}

function soundBox(d) {
  const id = d.job.id;
  const { sheet, tracks, problems } = d.sound;
  const usable = tracks.filter((t) => t.usable);
  const beats = d.parsed.beats;
  const hasVerse = Boolean(d.parsed.opening?.verse?.length);
  const head = h('div', { class: 'row between' },
    h('h2', { text: 'Music, beat by beat' }),
    sheet ? h('span', { class: 'chip approved', text: sheet.planned?.by ? `Planned by ${sheet.planned.by}${sheet.edited ? ', edited' : ''}` : 'Cue sheet' }) : h('span', { class: 'chip', text: 'Not planned' }));
  const intro = h('p', { class: 'meta', text: 'Each beat\u2019s Sound line says what it should feel like. The bed is the music under the narration; a cue is a motif or sting for one beat, under its words or alone in a pause after them. Only music with a licence can be picked.' });
  const libNote = usable.length
    ? h('p', { class: 'meta', text: `${usable.length} track(s) with a licence in the library.` })
    : h('p', { class: 'note', text: 'The music library has no track with a licence yet. In Terminal: wbp music add <file> --licence "own recording" --source "\u2026". Or upload music for this video below and give it a licence.' });
  const blocked = tracks.filter((t) => !t.usable);
  const blockedNote = blocked.length > 0 && h('details', {}, h('summary', { class: 'meta', text: `${blocked.length} track(s) can\u2019t be used yet` }),
    h('ul', {}, blocked.map((t) => h('li', { class: 'meta', text: `${t.file}: ${t.problems.join(', ')}` }))));
  const plan = h('button', { class: sheet ? 'quiet' : 'primary', onclick: async (e) => {
    if (sheet && !(await confirmBox('Plan the music again?', 'Your model writes a new cue sheet and your changes to this one are lost.', 'Plan again'))) return;
    act('sound', { id }, e.currentTarget);
  } }, sheet ? 'Plan again' : 'Plan the music');
  if (!sheet) return h('section', { class: 'opening-box sound-box' }, head, intro, libNote, blockedNote, h('div', { class: 'row' }, plan));

  const trackSelect = (value, label, onlyBeds) => {
    const list = usable.filter((t) => !onlyBeds || t.role === 'bed');
    const known = list.some((t) => t.file === value);
    return h('select', { 'aria-label': label },
      h('option', { value: '', text: 'none' }),
      !known && value && h('option', { value, text: `${value} (can\u2019t be used)`, selected: true }),
      list.map((t) => h('option', { value: t.file, text: `${t.title} \u00b7 ${t.role}${t.moods.length ? ` \u00b7 ${t.moods.join(', ')}` : ''}`, selected: t.file === value })));
  };
  const range = (value, label) => h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(value), 'aria-label': label });
  const listen = (sel) => {
    const audio = h('audio', { controls: true, preload: 'none', class: 'sound-preview' });
    const set = () => {
      const f = sel.value;
      audio.hidden = !f;
      if (f) audio.src = at(f.startsWith('local/') ? `/files/${id}/${f}` : `/music/${encodeURIComponent(f).replace(/%2F/g, '/')}`);
    };
    sel.addEventListener('change', set);
    set();
    return audio;
  };

  const bedSel = trackSelect(sheet.bed?.track ?? '', 'Bed under the narration', false);
  const bedVol = range(sheet.bed?.volume ?? 0.25, 'Bed volume');
  const verseBed = h('input', { type: 'checkbox', checked: Boolean(sheet.opening?.bed), 'aria-label': 'Bed plays under the verse' });
  const rows = beats.map((bt, i) => {
    const b = sheet.beats.find((x) => x.beat === i + 1) ?? { bed: true, cue: null };
    const bed = h('input', { type: 'checkbox', checked: b.bed !== false, 'aria-label': `Bed under beat ${i + 1}` });
    const cue = trackSelect(b.cue?.track ?? '', `Cue for beat ${i + 1}`, false);
    const at = h('select', { 'aria-label': `When the cue of beat ${i + 1} plays` },
      h('option', { value: 'under', text: 'under the words', selected: b.cue?.at !== 'after' }),
      h('option', { value: 'after', text: 'alone, after the words', selected: b.cue?.at === 'after' }));
    const vol = range(b.cue?.volume ?? 0.6, `Cue volume, beat ${i + 1}`);
    const cueOpts = h('span', { class: 'row' }, at, vol);
    const sync = () => { cueOpts.hidden = !cue.value; };
    cue.addEventListener('change', sync);
    sync();
    const el = h('div', { class: 'cue-row' },
      h('div', {},
        h('p', { class: 'label', text: `Beat ${i + 1}${bt.kind ? ` \u00b7 ${bt.kind}` : ''}` }),
        h('p', { class: 'meta', text: bt.sound ? `Sound: ${bt.sound}` : 'No sound note' }),
        h('p', { class: 'meta cue-words', text: ((w) => (w.length > 14 ? `${w.slice(0, 14).join(' ')}\u2026` : w.join(' ')))(bt.narration.split(/\s+/)) })),
      h('div', { class: 'cue-controls' },
        h('label', { class: 'row' }, bed, h('span', { text: 'bed plays' })),
        h('span', { class: 'row' }, cue, cueOpts),
        listen(cue)));
    return { el, read: () => ({ beat: i + 1, bed: bed.checked, cue: cue.value ? { track: cue.value, at: at.value, volume: Number(vol.value) } : null }) };
  });
  const save = h('button', { class: 'primary', onclick: async () => {
    save.disabled = true;
    try {
      await api('PUT', `/api/jobs/${id}/sound`, {
        bed: bedSel.value ? { track: bedSel.value, volume: Number(bedVol.value) } : null,
        opening: { bed: verseBed.checked },
        beats: rows.map((r) => r.read()),
      });
      toast('Cue sheet saved. Render again to hear it.');
      route();
    } catch (err) {
      toast(err.message, true);
    } finally {
      save.disabled = false;
    }
  } }, 'Save cue sheet');
  return h('section', { class: 'opening-box sound-box' }, head, intro, libNote, blockedNote,
    problems.length > 0 && h('div', { class: 'error' }, h('p', { text: 'The cue sheet can\u2019t be used as it is:' }), h('ul', {}, problems.map((p) => h('li', { text: p })))),
    h('div', { class: 'cue-row cue-bed' },
      h('div', {}, h('p', { class: 'label', text: 'Bed' }), h('p', { class: 'meta', text: 'Loops under the narration and dips when the voice speaks.' })),
      h('div', { class: 'cue-controls' }, h('span', { class: 'row' }, bedSel, bedVol), listen(bedSel),
        hasVerse && h('label', { class: 'row' }, verseBed, h('span', { text: 'also under the recited verse' })))),
    rows.map((r) => r.el),
    h('div', { class: 'row' }, save, plan));
}

// ---------- your own files: opening recording, music, scene images ----------

async function sendMedia(jobId, kind, file, n) {
  const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const q = new URLSearchParams({ kind, ext, ...(n ? { n: String(n) } : {}) });
  const res = await fetch(`/api/jobs/${jobId}/media?${q}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

async function dropMedia(jobId, kind, n) {
  const q = new URLSearchParams({ kind, ...(n ? { n: String(n) } : {}) });
  return api('DELETE', `/api/jobs/${jobId}/media?${q}`);
}

// A button that opens a file picker and uploads the file.
function pickButton(label, accept, onFile, cls = '') {
  const input = h('input', { type: 'file', accept, class: 'file', tabindex: '-1', 'aria-hidden': 'true' });
  const btn = h('button', { type: 'button', class: cls, onclick: () => input.click() }, label);
  input.addEventListener('change', async () => {
    const f = input.files[0];
    input.value = '';
    if (!f) return;
    btn.disabled = true;
    const was = btn.textContent;
    btn.textContent = 'Uploading…';
    try {
      await onFile(f);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = was;
    }
  });
  return h('span', { class: 'pick' }, btn, input);
}

const AUDIO_TYPES = 'audio/*,.mp3,.m4a,.wav,.aac,.ogg,.opus,.amr,.webm,.3gp';

// What the fact brief is drawn from: passages a person trusts, and the
// Wikipedia article if there is one. Without any, the brief comes from the
// model's memory and every fact needs a source found for it.
function sourcesBox(d) {
  const id = d.job.id;
  const list = d.sources ?? [];
  const briefed = d.job.stage === 'briefed';
  const label = h('input', { type: 'text', placeholder: 'What it is, e.g. \u201cInterview with the composer, 1998\u201d', 'aria-label': 'Source' });
  const url = h('input', { type: 'url', placeholder: 'https://\u2026 (optional)', 'aria-label': 'Link' });
  const text = h('textarea', { rows: 6, placeholder: 'Paste the passage about this story', 'aria-label': 'Text' });
  const web = d.job.source?.kind === 'web';
  const wikiTitle = h('input', { type: 'text', placeholder: web ? 'Exact article title, e.g. Retrieval-augmented generation' : 'Exact article title (optional)', 'aria-label': 'Wikipedia article' });
  const webWords = h('input', { type: 'text', placeholder: `Search words (empty: \u201c${(d.job.source?.title ?? '').slice(0, 50)}\u201d)`, 'aria-label': 'Search the web for' });
  const add = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api('POST', `/api/jobs/${id}/sources`, { label: label.value, url: url.value, text: text.value });
      toast(briefed ? 'Source added. Write the brief again to use it.' : 'Source added');
      route();
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
  return h('section', { class: 'opening-box sources-box' },
    h('div', { class: 'row between' },
      h('h2', { text: 'Sources' }),
      h('span', { class: list.length ? 'chip uploaded' : 'chip', text: list.length ? `${list.length} source${list.length > 1 ? 's' : ''}` : 'Model\u2019s memory only' })),
    h('p', { class: 'meta', text: web
      ? 'Pages the web search found. The script is written from these, not from the model\u2019s memory: remove one that is off topic, find more with other words, or paste a page you trust.'
      : 'The brief takes its facts from these first and says which one each fact came from, so you check it there. Paste the passage itself: an interview, a book page, liner notes.' }),
    list.length > 0 && h('ul', { class: 'source-list' }, list.map((x) => h('li', {},
      h('div', { class: 'row between' },
        h('span', {}, x.kind === 'official' && h('span', { class: 'chip ok', title: 'From the official documentation: the source of truth', text: 'official' }), ' ', h('strong', { text: `${x.id} \u00b7 ${x.label}` })),
        h('button', { class: 'quiet danger', onclick: async () => {
          try {
            await api('DELETE', `/api/jobs/${id}/sources/${x.id}`);
            toast(`${x.id} removed`);
            route();
          } catch (err) {
            toast(err.message, true);
          }
        } }, 'Remove')),
      h('p', { class: 'meta' }, `${x.kind} \u00b7 ${x.chars.toLocaleString()} characters`, x.url && ' \u00b7 ', x.url && h('a', { href: x.url, target: '_blank', rel: 'noopener', text: 'open' })),
      h('p', { class: 'readonly', text: `${x.preview}${x.chars > x.preview.length ? '\u2026' : ''}` }),
    ))),
    h('details', {},
      h('summary', { style: 'cursor:pointer;font-weight:600', text: 'Paste a source' }),
      h('div', { class: 'stack', style: 'margin-top:10px;display:grid;gap:8px' }, label, url, text,
        h('div', { class: 'row' }, h('button', { onclick: add }, 'Add source')))),
    h('div', { class: 'row', style: 'margin-top:10px' },
      h('button', { class: 'primary', title: 'Your model reads these sources, says what the video still needs, and searches the web for it (up to 3 searches)', onclick: (e) => act('gaps', { id }, e.currentTarget) }, 'Fill the gaps'),
      webWords,
      h('button', { title: 'Searches the web with these words and keeps up to 3 new pages here (one search)', onclick: (e) => act('websources', { id, query: webWords.value }, e.currentTarget) }, 'Find more on the web')),
    h('div', { class: 'row', style: 'margin-top:10px' },
      !web && wikiTitle,
      !web && h('button', { title: web ? 'Takes the Wikipedia article with exactly this title' : 'Finds the article about this song; with a title, takes that article', onclick: (e) => {
        if (web && !wikiTitle.value.trim()) return toast('Type the exact title of a Wikipedia article first', true);
        act('wikipedia', { id, title: wikiTitle.value }, e.currentTarget);
      } }, 'Look it up on Wikipedia'),
      briefed && h('button', { class: 'primary', title: 'Your current brief, with its ticks, is kept as brief.prev.md', onclick: (e) => act('rebrief', { id }, e.currentTarget) }, 'Write the brief again')),
  );
}

// The proofreader: mistakes in the narration and words the voice would say wrong.
function proofBox(d) {
  const { job } = d;
  const r = d.proofread;
  const pending = r ? r.issues.filter((i) => !r.applied.includes(i.quote)).length + r.say.filter((w) => !r.learned.includes(w.word)).length : 0;
  return h('section', { class: 'box', style: 'margin-top:24px' },
    h('h3', { text: 'Proofreading' }),
    h('p', { class: 'meta', text: r
      ? `Read by ${r.by} on ${new Date(r.at).toLocaleString()}. ${r.issues.length || r.say.length ? '' : 'Nothing to correct.'}`
      : 'Your model reads the narration for spelling, accents and grammar (keeping the regional way of speaking), and lists names the voice would say wrong with a spelling that makes it say them right.' }),
    r && r.issues.length > 0 && h('ul', { class: 'findings' }, r.issues.map((i) => h('li', {},
      h('span', { class: `chip ${r.applied.includes(i.quote) ? 'ok' : ''}`, text: r.applied.includes(i.quote) ? 'fixed' : i.kind }), ' ',
      h('s', { text: i.quote }), ' → ', h('strong', { text: i.fix }),
      h('span', { class: 'meta', text: ` ${i.problem}` })))),
    r && r.say.length > 0 && h('div', {},
      h('p', { class: 'meta', text: 'How the voice should say these (saved in voice/pronunciation.json, for every video):' }),
      h('ul', { class: 'findings' }, r.say.map((w) => h('li', {},
        h('span', { class: `chip ${r.learned.includes(w.word) ? 'ok' : ''}`, text: r.learned.includes(w.word) ? 'learned' : 'say' }), ' ',
        h('strong', { text: w.word }), ' as ', h('strong', { text: w.as }), h('span', { class: 'meta', text: ` ${w.why}` }))))),
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', { class: r ? 'quiet' : '', onclick: (e) => act('proofread', { id: job.id }, e.currentTarget) }, r ? 'Proofread again' : 'Proofread the script'),
      pending > 0 && h('button', {
        onclick: async (e) => {
          const note = job.stage === 'approved' ? ' Scenes whose words change are narrated again at the next render.' : '';
          if (await confirmBox('Apply the corrections?', `The fixes go into the script and the names into the voice's pronunciation list.${note}`, 'Apply')) {
            act('proofread', { id: job.id, apply: true }, e.currentTarget);
          }
        },
      }, `Apply ${pending}`),
    ),
  );
}

// The final reviewer's findings on the rendered video.
function reviewBox(d) {
  const r = d.review;
  const fixes = r.problems.filter((p) => p.severity === 'fix');
  const notes = r.problems.filter((p) => p.severity !== 'fix');
  const item = (p) => h('li', {},
    h('span', { class: `chip ${p.severity === 'fix' ? 'failed' : ''}`, text: p.area }), ' ',
    h('strong', { text: p.scene ? `Scene ${p.scene}` : 'Whole video' }), ` ${p.text}`);
  return h('section', { class: 'box', style: 'margin-top:20px' },
    h('h3', { text: r.passed ? 'Check: nothing to fix' : `Check: ${fixes.length} to fix` }),
    fixes.length > 0 && h('ul', { class: 'findings' }, fixes.map(item)),
    notes.length > 0 && h('details', { open: fixes.length === 0 },
      h('summary', { class: 'meta', style: 'cursor:pointer', text: `${notes.length} to listen to or look at` }),
      h('ul', { class: 'findings' }, notes.map(item))),
    h('p', { class: 'meta', text: 'Whisper can mishear regional words; you decide. A wrong word: fix the script or the pronunciation list, delete that scene\'s .wav and render again. A wrong drawing: delete its .png.' }),
  );
}

function musicBox(d) {
  const m = d.media?.music;
  return h('section', { class: 'opening-box music-box' },
    h('div', { class: 'row between' },
      h('h2', { text: 'Background music' }),
      m ? h('span', { class: 'chip uploaded', text: 'Under the whole video' }) : h('span', { class: 'chip', text: 'None' })),
    h('p', { class: 'meta', text: 'An mp3 or similar, played softly under the narration and dipping when the voice speaks. Use music you may monetize: your own, or a track from the YouTube Audio Library. Never the song itself.' }),
    d.sound?.sheet && h('p', { class: 'note', text: 'This story has a cue sheet: this music plays only if you pick it there as the bed (\u201cMusic uploaded for this video\u201d).' }),
    m && h('audio', { controls: true, preload: 'none', src: `/files/${d.job.id}/${m}?v=${Date.now()}` }),
    m && rightsForm(d, 'music.m4a'),
    h('div', { class: 'row' },
      pickButton(m ? 'Replace music' : 'Add music', AUDIO_TYPES, async (f) => {
        await sendMedia(d.job.id, 'music', f);
        toast('Music added. Render again to hear it in the video.');
        route();
      }, m ? '' : 'primary'),
      m && h('button', { class: 'quiet danger', onclick: async () => {
        await dropMedia(d.job.id, 'music');
        toast('Music removed');
        route();
      } }, 'Remove')),
  );
}

// Cut a piece out of audio you may use, for the whole video or one scene.
function clipBox(d) {
  const id = d.job.id;
  const sources = d.media?.sources ?? [];
  const scenes = d.local?.scenes ?? [];
  const upload = pickButton(sources.length ? 'Upload another' : 'Upload audio to clip from', AUDIO_TYPES, async (f) => {
    const name = f.name.replace(/\.[^.]+$/, '');
    const ext = (f.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
    const res = await fetch(`/api/jobs/${id}/media?${new URLSearchParams({ kind: 'clip-source', ext, name })}`, { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    toast('Uploaded. Pick the start and end.');
    route();
  }, sources.length ? '' : 'primary');
  const parts = [
    h('h2', { text: 'Clip music' }),
    h('p', { class: 'meta', text: 'Upload audio you have the rights to (YouTube Audio Library, your own recording, a licensed song), then cut the piece you want.' }),
  ];
  if (!sources.length) return h('section', { class: 'opening-box clip-box' }, ...parts, h('div', { class: 'row' }, upload));

  const pick = h('select', { 'aria-label': 'Audio to clip from' }, sources.map((x) => h('option', { value: x.id, text: x.name })));
  const audio = h('audio', { controls: true, preload: 'metadata' });
  const rightsSlot = h('div');
  const setSrc = () => {
    audio.src = at(`/files/${id}/${sources.find((x) => x.id === pick.value).url}`);
    rightsSlot.replaceChildren(rightsForm(d, `uploads/${pick.value}.m4a`));
  };
  pick.addEventListener('change', setSrc);
  setSrc();
  const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  const field = (label) => {
    const input = h('input', { type: 'number', min: '0', step: '0.1', value: '0', 'aria-label': `${label} in seconds` });
    const now = h('button', { type: 'button', class: 'quiet small', onclick: () => { input.value = audio.currentTime.toFixed(1); show(); } }, 'Set from player');
    return { input, el: h('label', { class: 'clip-field' }, h('span', { text: `${label} (s)` }), input, now) };
  };
  const st = field('Start'), en = field('End');
  const len = h('span', { class: 'meta' });
  const show = () => {
    const a = Number(st.input.value), b = Number(en.input.value);
    len.textContent = b > a ? `${fmt(a)} to ${fmt(b)}, ${(b - a).toFixed(1)} s` : 'Set an end after the start';
  };
  st.input.addEventListener('input', show);
  en.input.addEventListener('input', show);
  audio.addEventListener('loadedmetadata', () => { if (Number(en.input.value) === 0) { en.input.value = Math.min(audio.duration, 15).toFixed(1); show(); } });
  let stopAt = null;
  audio.addEventListener('timeupdate', () => { if (stopAt != null && audio.currentTime >= stopAt) { audio.pause(); stopAt = null; } });
  const play = h('button', { type: 'button', onclick: () => {
    audio.currentTime = Number(st.input.value);
    stopAt = Number(en.input.value);
    audio.play();
  } }, 'Play the cut');

  const where = h('select', { 'aria-label': 'Where the clip goes' },
    h('option', { value: 'music', text: 'Background music, whole video (loops)' }),
    scenes.map((sc) => h('option', { value: String(sc.n), text: `Under scene ${sc.n}: ${sc.narration.slice(0, 50)}…` })));
  const vol = h('input', { type: 'range', min: '0.1', max: '1', step: '0.05', value: '0.5', 'aria-label': 'Clip volume' });
  const volRow = h('label', { class: 'clip-field' }, h('span', { text: 'Volume under the voice' }), vol);
  const syncVol = () => { volRow.hidden = where.value === 'music'; };
  where.addEventListener('change', syncVol);
  syncVol();
  const use = h('button', { class: 'primary', onclick: async () => {
    use.disabled = true;
    try {
      const scene = where.value !== 'music';
      await api('POST', `/api/jobs/${id}/clips`, {
        source: pick.value, start: Number(st.input.value), end: Number(en.input.value),
        target: scene ? 'scene' : 'music', n: scene ? Number(where.value) : undefined, volume: Number(vol.value),
      });
      toast(scene ? `Clip set under scene ${where.value}. Render again to hear it.` : 'Clip set as background music. Render again to hear it.');
      route();
    } catch (err) {
      toast(err.message, true);
    } finally {
      use.disabled = false;
    }
  } }, 'Use this clip');
  show();
  return h('section', { class: 'opening-box clip-box' }, ...parts,
    h('div', { class: 'row' }, pick, upload),
    audio,
    rightsSlot,
    h('div', { class: 'row' }, st.el, en.el),
    h('div', { class: 'row' }, play, len),
    h('div', { class: 'row' }, where, volRow),
    h('div', { class: 'row' }, use),
    scenes.length === 0 && h('p', { class: 'meta', text: 'Render once to put clips under single scenes.' }),
  );
}

// ---------- opening quote (after approval) ----------

// The song's first lines, recited at the start of the video. Editable until
// the video is made; render.py reads them from script.md.
function openingBox(d) {
  const o = d.parsed.opening ?? { song: '', composer: '', verse: [] };
  const field = (label, value, attrs = {}) => {
    const input = h('input', { type: 'text', value: value ?? '', ...attrs });
    return [input, h('label', { class: 'opening-field' }, h('span', { class: 'label', text: label }), input)];
  };
  const [song, songField] = field('Song', o.song);
  const [composer, composerField] = field('Composer', o.composer);
  const [l1, l1Field] = field('First line, exactly as sung', o.verse[0], { placeholder: 'Leave both lines empty for no opening' });
  const [l2, l2Field] = field('Second line (optional)', o.verse[1]);
  const words = h('span', { class: 'meta' });
  const count = () => {
    const n = `${l1.value} ${l2.value}`.split(/\s+/).filter(Boolean).length;
    words.textContent = n ? `${n} of 30 words` : 'No opening: the video starts with the story';
    words.classList.toggle('over', n > 30);
  };
  for (const i of [l1, l2]) i.addEventListener('input', count);
  count();
  const save = h('button', { class: 'primary', onclick: async () => {
    save.disabled = true;
    try {
      await api('PUT', `/api/jobs/${d.job.id}/opening`, { song: song.value, composer: composer.value, verse: [l1.value, l2.value] });
      toast(l1.value.trim() || l2.value.trim() ? 'Opening saved. The next render starts with it.' : 'Opening removed');
      route();
    } catch (err) {
      toast(err.message, true);
    } finally {
      save.disabled = false;
    }
  } }, 'Save opening');
  const player = h('div', { class: 'opening-preview' });
  const status = h('span', { class: 'meta', 'aria-live': 'polite' });
  const hear = h('button', { onclick: async () => {
    if (!l1.value.trim() && !l2.value.trim()) {
      toast('Type the song\'s first line in "First line, exactly as sung", then press Hear the opening.', true);
      l1.focus();
      return;
    }
    hear.disabled = true;
    try {
      // Save what's typed first, so the preview is what the render will say.
      await api('PUT', `/api/jobs/${d.job.id}/opening`, { song: song.value, composer: composer.value, verse: [l1.value, l2.value] });
      const t = await api('POST', `/api/jobs/${d.job.id}/opening/preview`, {});
      status.textContent = 'Speaking in your voice…';
      stream(t.id, (line) => (status.textContent = line.slice(0, 90)), (st, err) => {
        hear.disabled = false;
        if (st !== 'done') { status.textContent = err; return toast(err, true); }
        status.textContent = 'Saved. This is how the video will start:';
        const audio = h('audio', { controls: true, autoplay: true, src: `${t.url}?v=${Date.now()}` });
        player.replaceChildren(audio);
      });
    } catch (err) {
      hear.disabled = false;
      toast(err.message, true);
    }
  } }, 'Hear the opening');
  return h('section', { class: 'opening-box' },
    h('div', { class: 'row between' },
      h('h2', { text: 'Opening' }),
      o.verse.length ? h('span', { class: 'chip uploaded', text: 'Recited first' }) : h('span', { class: 'chip', text: 'Empty' })),
    h('p', { class: 'meta', text: 'Up to two lines of the song, recited (not sung) in your voice before the story, then the song and its composer are said and written on the board. A short credited quote; type the lines yourself.' }),
    h('div', { class: 'opening-grid' }, songField, composerField, l1Field, l2Field),
    h('div', { class: 'row' }, save, hear, words),
    status, player,
    h('div', { class: 'own-voice' },
      h('p', { class: 'label', text: d.media?.openingVoice ? 'The opening uses your recording' : 'Or use your own recording, sung or spoken' }),
      d.media?.openingVoice && h('audio', { controls: true, preload: 'none', src: `/files/${d.job.id}/${d.media.openingVoice}?v=${Date.now()}` }),
      h('div', { class: 'row' },
        pickButton(d.media?.openingVoice ? 'Replace recording' : 'Upload recording', AUDIO_TYPES, async (f) => {
          await sendMedia(d.job.id, 'opening-voice', f);
          toast('Your recording will open the video. Render again to use it.');
          route();
        }),
        d.media?.openingVoice && h('button', { class: 'quiet danger', onclick: async () => {
          await dropMedia(d.job.id, 'opening-voice');
          toast('Back to the cloned voice for the opening');
          route();
        } }, 'Use the cloned voice')),
      h('p', { class: 'meta', text: 'Record the lines on your phone (Voice Memos), AirDrop it here, and upload. Keep it to the two lines above. Sung, the melody is the composer\'s too: check the private upload in YouTube Studio before publishing.' })),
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

  // ---- how every narration is told: style, seed, names ----
  const styleIn = h('input', { type: 'text', value: v.style ?? '', maxlength: '200', placeholder: 'Empty: as in your recording', 'aria-label': 'Delivery hint' });
  const STYLES = ['con energía, alegre, contando una historia en una parranda', 'cálido y cercano, como contándole a un amigo', 'pausado y emotivo'];
  const saveSettings = async (patch, msg) => {
    try { await api('PUT', '/api/voice/settings', patch); toast(msg); route(); } catch (err) { toast(err.message, true); }
  };
  const rows = h('div', { class: 'say-rows' });
  const addRow = (word = '', sayAs = '') => rows.append(h('div', { class: 'row say-row' },
    h('input', { type: 'text', value: word, placeholder: 'Name as written', 'aria-label': 'Word' }),
    h('input', { type: 'text', value: sayAs, placeholder: 'How to write it so it sounds right', 'aria-label': 'Say it as' }),
    h('button', { type: 'button', class: 'quiet small', 'aria-label': 'Remove', onclick: (e) => e.currentTarget.parentElement.remove() }, '×')));
  for (const [k, val] of Object.entries(v.pronunciations ?? {})) addRow(k, val);
  if (!Object.keys(v.pronunciations ?? {}).length) addRow();
  const settings = v.active && h('section', { class: 'voice-in narration-settings' },
    h('h2', { text: 'How it is told' }),
    v.engine === 'voxcpm2' && h('div', { class: 'grid-tight' },
      h('label', { class: 'label', text: 'Delivery hint (VoxCPM2): tried with every test and render' }),
      h('div', { class: 'row' }, styleIn,
        h('button', { onclick: () => saveSettings({ style: styleIn.value }, styleIn.value.trim() ? 'Hint saved for new renders' : 'Hint removed') }, 'Save hint')),
      h('div', { class: 'row' }, STYLES.map((t) => h('button', { type: 'button', class: 'quiet small', onclick: () => { styleIn.value = t; } }, t)))),
    h('p', { class: 'meta', text: v.seed != null
      ? `Seed ${v.seed} is kept: every scene starts from it, so the voice stays the same through the video.`
      : 'No seed kept yet: tests and new videos stay on the take you heard last. Keep the seed to hold it there whatever you test next.' }),
    v.seed != null && h('div', { class: 'row' }, h('button', { class: 'quiet small', onclick: () => saveSettings({ seed: null }, 'Seed forgotten; new videos follow your last test') }, 'Forget the seed')),
    h('label', { class: 'row' },
      h('input', { type: 'checkbox', checked: v.master !== false, 'aria-label': 'Polish every clip',
        onchange: (e) => saveSettings({ master: e.target.checked }, e.target.checked ? 'Clips are polished (EQ, de-esser, compressor)' : 'Clips are only levelled') }),
      h('span', { text: 'Polish every clip (EQ, de-esser, compressor). Off: only levelled, closer to the raw voice. Test again to hear it.' })),
    h('label', { class: 'label', text: 'How to say names: numbers and dates are already read out in words' }),
    rows,
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'quiet small', onclick: () => addRow() }, 'Add a name'),
      h('button', { onclick: async () => {
        const words = [...rows.querySelectorAll('.say-row')].map((r) => { const [w, x] = r.querySelectorAll('input'); return { word: w.value, say: x.value }; });
        try { await api('PUT', '/api/voice/pronunciations', { words }); toast('Names saved'); } catch (err) { toast(err.message, true); }
      } }, 'Save names')),
    h('p', { class: 'meta', text: 'Write a name the way it should sound, for example Wilfran as Uílfran. Test it with the name in the test sentence.' }),
  );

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
    const runTest = (newSeed) => async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        if (words.value.trim() !== x.text) await api('PUT', `/api/voice/${x.name}/text`, { text: words.value });
        const t = await api('POST', `/api/voice/${x.name}/test`, { text: say.value, newSeed, ...(x.active ? { style: styleIn.value } : {}) });
        testLog.textContent = 'Starting…';
        stream(t.id, (line) => (testLog.textContent = line), async (status, error) => {
          btn.disabled = false;
          if (status === 'done') { toast('Test ready. Press play.'); route(); }
          else { testLog.textContent = error; toast(error, true); }
        });
      } catch (err) { btn.disabled = false; toast(err.message, true); }
    };
    const testBtn = h('button', { class: 'primary', onclick: runTest(false) }, x.test ? 'Hear it again' : 'Hear a test');
    const newSeedBtn = x.test && h('button', { onclick: runTest(true), title: 'Another take of this voice. "Hear it again" stays on the take you heard last, also after you change the text' }, 'Try a new seed');
    const keep = x.active && x.test?.seed != null && x.test.seed !== v.seed && h('button', { class: 'go small', onclick: () => saveSettings({ seed: x.test.seed }, `Seed ${x.test.seed} kept: renders will sound like this test`) }, `Keep this take (seed ${x.test.seed})`);
    const useBtn = h('button', { class: 'go', onclick: async () => {
      if (!(await confirmBox(`Narrate with ${x.name}?`, 'New renders on this channel will speak in this voice. Videos already rendered keep theirs.', 'Use this voice'))) return;
      try {
        await api('POST', `/api/voice/${x.name}/use`, {});
        await refresh();
        toast(`New renders will use ${x.name}`);
        route();
      } catch (err) { toast(err.message, true); }
    } }, 'Use for narration');

    const rename = async () => {
      const to = await askBox(`Rename ${x.name}`, 'Letters, digits, - and _ (spaces become _). Videos that chose this voice keep it under the new name.', 'e.g. narrador_costeno', 'Rename');
      if (!to || to === x.name) return;
      try { await api('POST', `/api/voice/${x.name}/rename`, { to }); toast(`Renamed to ${to.replace(/\s+/g, '_')}`); await refresh(); route(); } catch (err) { toast(err.message, true); }
    };
    const remove = async () => {
      if (!(await confirmBox(`Delete ${x.name}?`, 'Its recording, words and test go to the voice/deleted folder of this channel, from where they can be put back by hand. Videos already rendered keep their sound.', 'Delete'))) return;
      try { const r = await api('DELETE', `/api/voice/${x.name}`); toast(`${x.name} moved to ${r.deleted}`); route(); } catch (err) { toast(err.message, true); }
    };
    const menu = h('div', { class: 'row voice-manage' },
      h('button', { class: 'quiet small', title: 'Give this voice another name', onclick: rename }, 'Rename'),
      h('button', { class: 'quiet small danger', disabled: x.active, title: x.active ? 'It narrates new videos: use another voice first' : 'Move this voice to voice/deleted', onclick: remove }, 'Delete'));

    return h('article', { class: `voice-card${x.active ? ' active' : ''}` },
      h('div', { class: 'row between' },
        h('h3', { text: x.name }),
        x.active ? h('span', { class: 'chip uploaded', text: 'Narrating new videos' }) : useBtn),
      menu,
      h('p', { class: 'meta', text: `${x.seconds ?? '?'} s kept${x.source ? `, ${x.source === 'upload' ? 'uploaded file' : 'recorded here'}` : ''}, ${ago(x.createdAt)}` }),
      h('div', { class: 'pair' },
        h('div', {}, h('p', { class: 'label', text: 'Reference' }), h('audio', { controls: true, preload: 'none', src: `/voice-files/${x.name}.wav` })),
        h('div', {}, h('p', { class: 'label', text: 'Test' }), x.test ? h('audio', { controls: true, preload: 'none', src: x.test.url }) : h('p', { class: 'meta', text: 'No test yet' }),
          x.test?.seed != null && h('p', { class: 'meta', text: `Seed ${x.test.seed}${x.test.style ? `, hint "${x.test.style}"` : ''}${x.test.seed === v.seed ? ', kept' : ''}` }), keep)),
      h('label', { class: 'label', text: 'What the reference says, word for word' }), words,
      h('div', { class: 'row' }, saveWords, x.fullText && x.fullText !== x.text && h('span', { class: 'meta', text: 'Only the first sentences were kept: 6 to 14 seconds clone best.' })),
      h('label', { class: 'label', text: 'Test sentence' }), say,
      h('div', { class: 'row' }, testBtn, newSeedBtn, testLog),
    );
  }

  return h('div', { class: 'voice view-enter' },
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
    settings,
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
  const active = page === 'job' ? 'board' : state?.noChannel ? 'channels' : page || 'board';
  for (const a of document.querySelectorAll('[data-nav]')) {
    if (a.dataset.nav === active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  try {
    if (!state) await refresh();
    let node;
    if (page === 'job' && arg) node = await jobView(arg);
    else if (page === 'assistant') node = assistantView();
    else if (page === 'voice') node = await voiceView();
    else if (page === 'activity') node = activityView(arg);
    else if (page === 'channels' || state.noChannel) node = await channelsView();
    else node = boardView();
    view.replaceChildren(node);
  } catch (err) {
    view.replaceChildren(
      h('p', { class: 'error', text: err.message }),
      h('p', { style: 'margin-top:14px' }, h('a', { href: '#/board', text: '← Back to the board' })),
    );
  }
}

window.addEventListener('hashchange', async () => {
  await refresh().catch(() => {});
  route();
  view.focus({ preventScroll: true });
});

// ---- models at work: what every agent is asking every model, live ----
// Steps come over /api/activity/stream: one per thing one agent asks one model
// (the art director rewriting scene 4, the narrator's second take, the
// proofreader...). Running ones tick every second, so a long one is visibly
// alive rather than a silent, humming Mac.

const models = { steps: new Map(), loaded: [], open: false, es: null };

function fmtMs(ms) {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

// A run of steps by the same agent on the same model (the listener going
// through 23 scenes) is one row: how many, the latest, and the time in all.
function groupSteps(steps) {
  const out = [];
  for (const st of steps) {
    const g = out.at(-1);
    if (g && st.status === 'done' && g.status === 'done' && g.agent === st.agent && g.model === st.model && g.jobId === st.jobId) {
      g.count += 1;
      g.ms += st.ms ?? 0;
    } else out.push({ ...st, count: 1, ms: st.ms ?? 0 });
  }
  return out;
}

function stepItem(st) {
  const ms = st.status === 'running' ? Date.now() - st.startedAt : st.ms ?? 0;
  const here = /^#\/job\/([^/]+)/.exec(location.hash)?.[1];
  const time = st.status === 'running' ? fmtMs(ms) : st.status === 'error' ? `failed · ${fmtMs(ms)}` : fmtMs(ms);
  return h('li', { class: `step ${st.status}` },
    h('span', { class: 'who', text: st.count > 1 ? `${st.agent} ×${st.count}` : st.agent }),
    h('span', { class: 'time', title: st.count > 1 ? 'all of them together' : '', text: time }),
    st.what ? h('span', { class: 'what', title: st.what, text: st.count > 1 ? `latest: ${st.what}` : st.what }) : null,
    h('span', { class: 'model', text: st.model }),
    st.jobId && st.jobId !== here ? h('span', { class: 'job' }, h('a', { href: `#/job/${st.jobId}`, text: st.jobId })) : null,
    st.status === 'error' && st.detail ? h('span', { class: 'detail', text: st.detail }) : null,
  );
}

function renderModels() {
  const all = [...models.steps.values()];
  const now = all.filter((s) => s.status === 'running').sort((a, b) => a.startedAt - b.startedAt);
  const done = groupSteps(all.filter((s) => s.status !== 'running').sort((a, b) => (b.startedAt + (b.ms ?? 0)) - (a.startedAt + (a.ms ?? 0)))).slice(0, 30);
  const dot = document.getElementById('models-dot');
  dot.className = `models-dot${now.length ? ' on' : done[0]?.status === 'error' ? ' err' : ''}`;
  document.getElementById('models-label').textContent = now.length
    ? `${now.length === 1 ? now[0].agent : `${now.length} models`} working`
    : 'Models idle';
  if (!models.open) return;
  document.getElementById('models-now').replaceChildren(...(now.length ? now.map(stepItem) : [h('li', { class: 'empty', text: 'Nothing running. Steps show up here as soon as an agent asks a model.' })]));
  document.getElementById('models-done').replaceChildren(...(done.length ? done.map(stepItem) : [h('li', { class: 'empty', text: 'Nothing yet.' })]));
  document.getElementById('models-loaded').replaceChildren(...(models.loaded.length
    ? models.loaded.map((m) => h('span', { class: 'mchip', title: m.until ? `in memory until ${new Date(m.until).toLocaleTimeString()}` : '', text: `${m.name}${m.gb ? ` · ${m.gb} GB` : ''}` }))
    : [h('span', { class: 'none', text: 'Ollama holds no model in memory.' })]));
}

function setModelsOpen(open) {
  models.open = open;
  localStorage.setItem('wbp.models', open ? 'open' : 'closed');
  document.getElementById('models').hidden = !open;
  document.body.classList.toggle('models-open', open);
  document.getElementById('models-toggle').setAttribute('aria-expanded', String(open));
  if (open) loadModels();
  renderModels();
}

async function loadModels() {
  try {
    const a = await api('GET', '/api/activity');
    models.loaded = a.loaded;
    for (const st of a.steps) models.steps.set(st.key, st);
    renderModels();
  } catch {}
}

function watchModels() {
  models.es?.close();
  const es = new EventSource('/api/activity/stream');
  models.es = es;
  es.onmessage = (e) => {
    const st = JSON.parse(e.data);
    const fresh = !models.steps.has(st.key);
    models.steps.set(st.key, st);
    if (models.steps.size > 300) models.steps.delete(models.steps.keys().next().value);
    renderModels();
    if (fresh && models.open) loadModels(); // a new step may have loaded a model
  };
  es.onerror = () => {
    es.close();
    setTimeout(watchModels, 3000);
  };
}

document.getElementById('models-toggle').addEventListener('click', () => setModelsOpen(!models.open));
document.getElementById('models-close').addEventListener('click', () => setModelsOpen(false));
setModelsOpen(localStorage.getItem('wbp.models') === 'open');
loadModels();
watchModels();
setInterval(() => {
  if (document.hidden) return;
  if ([...models.steps.values()].some((s) => s.status === 'running')) renderModels();
}, 1000);
setInterval(() => {
  if (!document.hidden && models.open) loadModels();
}, 10000);

await refresh().catch((err) => toast(err.message, true));
route();

setInterval(() => {
  if (document.hidden || document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.classList.contains('filter-input')) return;
  refresh().then(() => {
    if (!location.hash.startsWith('#/job/') && !location.hash.startsWith('#/assistant') && !location.hash.startsWith('#/activity') && !location.hash.startsWith('#/voice')) route();
  }).catch(() => {});
}, 15000);
