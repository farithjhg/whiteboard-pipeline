// The sound a video may use, and the right to use it.
//
//   music/library.json   the channel's tracks: what each is for and its licence
//   output/<id>/local/rights.json   licences of a job's own uploads (UI)
//   output/<id>/local/sounds.json   what the last render mixed in (render.py)
//
// "wbp upload" refuses a video whose mix has a sound without a licence.

import fs from 'node:fs';
import path from 'node:path';

// bed: music under the narration. motif: a short melody that comes back.
// sting: a few seconds that mark a moment.
export const ROLES = ['bed', 'motif', 'sting'];

const NO_LICENCE = /^\s*(|unknown|none|\?+|tbd|todo)\s*$/i;
export const hasLicence = (s) => typeof s === 'string' && !NO_LICENCE.test(s);

export function loadLibrary(cfg) {
  const file = cfg.paths.library;
  if (!fs.existsSync(file)) return { file, tracks: [] };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${path.relative(cfg.paths.root, file)} is not valid JSON: ${err.message}`);
  }
  const tracks = (Array.isArray(data) ? data : data.tracks ?? []).map((t) => ({
    file: String(t.file ?? ''),
    title: String(t.title ?? path.basename(String(t.file ?? ''))),
    role: ROLES.includes(t.role) ? t.role : 'bed',
    moods: (t.moods ?? []).map(String),
    licence: String(t.licence ?? t.license ?? ''),
    source: String(t.source ?? ''),
    credit: String(t.credit ?? ''),
    ...(t.notes ? { notes: String(t.notes) } : {}),
  }));
  return { file, tracks };
}

function saveLibrary(cfg, tracks) {
  fs.mkdirSync(path.dirname(cfg.paths.library), { recursive: true });
  fs.writeFileSync(cfg.paths.library, JSON.stringify({ tracks }, null, 2) + '\n');
}

// What is wrong with one track, in words; [] when it can be used.
export function trackProblems(cfg, t) {
  const out = [];
  if (!t.file) out.push('no file');
  else if (!fs.existsSync(path.resolve(cfg.paths.root, t.file))) out.push(`${t.file} is missing`);
  if (!hasLicence(t.licence)) out.push('no licence');
  if (!t.source.trim()) out.push('no source (where it came from)');
  return out;
}

// Copy a file into the library folder (unless it is in it already) and list it.
export function addTrack(cfg, file, { title, role = 'bed', moods = [], licence, source, credit = '' } = {}) {
  if (!fs.existsSync(file)) throw new Error(`No file ${file}`);
  if (!ROLES.includes(role)) throw new Error(`--role is one of ${ROLES.join(', ')}`);
  if (!hasLicence(licence)) throw new Error('Say under what licence the channel may use it: --licence "own recording" (or "YouTube Audio Library", "bought from …")');
  if (!source?.trim()) throw new Error('Say where it came from: --source "recorded by …, 2026" (or a URL)');
  const dir = path.dirname(cfg.paths.library);
  const abs = path.resolve(file);
  let dest = abs;
  if (path.relative(dir, abs).startsWith('..')) {
    fs.mkdirSync(dir, { recursive: true });
    dest = path.join(dir, path.basename(abs));
    if (fs.existsSync(dest)) throw new Error(`${path.relative(cfg.paths.root, dest)} already exists; rename the file`);
    fs.copyFileSync(abs, dest);
  }
  const rel = path.relative(cfg.paths.root, dest).split(path.sep).join('/');
  const { tracks } = loadLibrary(cfg);
  if (tracks.some((t) => t.file === rel)) throw new Error(`${rel} is in the library already`);
  const track = { file: rel, title: title || path.basename(rel, path.extname(rel)), role, moods, licence, source, credit };
  saveLibrary(cfg, [...tracks, track]);
  return track;
}

// Give a track already in the library its licence (or correct it).
export function setTrackRights(cfg, file, { licence, source, credit } = {}) {
  const { tracks } = loadLibrary(cfg);
  const rel = String(file).split(path.sep).join('/');
  const t = tracks.find((x) => x.file === rel || x.file === path.relative(cfg.paths.root, path.resolve(file)).split(path.sep).join('/'));
  if (!t) throw new Error(`${file} is not in ${path.relative(cfg.paths.root, cfg.paths.library)}; add it with wbp music add`);
  if (!hasLicence(licence)) throw new Error('Say under what licence the channel may use it: --licence "own recording" (or "YouTube Audio Library", "bought from …")');
  t.licence = licence;
  if (source !== undefined) t.source = source;
  if (credit !== undefined) t.credit = credit;
  if (!t.source.trim()) throw new Error('Say where it came from: --source "recorded by …, 2026" (or a URL)');
  saveLibrary(cfg, tracks);
  return t;
}

// ---- a job's own uploads (wbp ui) ----

const localDir = (cfg, id) => path.join(cfg.paths.output, id, 'local');

export function readRights(cfg, id) {
  const f = path.join(localDir(cfg, id), 'rights.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
}

// `file` is relative to output/<id>/local, e.g. "music.m4a" or "uploads/source-1.m4a".
export function setRights(cfg, id, file, { licence, source, credit = '' }) {
  const rights = readRights(cfg, id);
  rights[file] = { licence: String(licence ?? '').slice(0, 200), source: String(source ?? '').slice(0, 300), credit: String(credit ?? '').slice(0, 200) };
  fs.mkdirSync(localDir(cfg, id), { recursive: true });
  fs.writeFileSync(path.join(localDir(cfg, id), 'rights.json'), JSON.stringify(rights, null, 2));
  return rights;
}

export function dropRights(cfg, id, file) {
  const rights = readRights(cfg, id);
  if (!(file in rights)) return;
  delete rights[file];
  fs.writeFileSync(path.join(localDir(cfg, id), 'rights.json'), JSON.stringify(rights, null, 2));
}

// ---- what a rendered video holds ----

// The render's ledger, or, for a video rendered before there was one, the
// job's uploaded music and scene clips.
export function soundsUsed(cfg, id) {
  const dir = localDir(cfg, id);
  const ledger = path.join(dir, 'sounds.json');
  if (fs.existsSync(ledger)) return { ledger: true, sounds: JSON.parse(fs.readFileSync(ledger, 'utf8')).sounds ?? [] };
  const sounds = [];
  if (fs.existsSync(path.join(dir, 'music.m4a'))) sounds.push({ file: 'music.m4a', where: 'job', use: 'bed' });
  const m = path.join(dir, 'scenes.json');
  for (const sc of fs.existsSync(m) ? JSON.parse(fs.readFileSync(m, 'utf8')).scenes ?? [] : []) {
    if (sc.clip && fs.existsSync(path.join(dir, sc.clip.file))) sounds.push({ file: sc.clip.file, where: 'job', use: `scene ${sc.n}`, from: `uploads/${sc.clip.source}.m4a` });
  }
  return { ledger: false, sounds };
}

// Each sound with the licence that covers it (or null).
export function rightsOf(cfg, id, sounds = soundsUsed(cfg, id).sounds) {
  const library = new Map(loadLibrary(cfg).tracks.map((t) => [t.file, t]));
  const own = readRights(cfg, id);
  return sounds.map((s) => {
    const r = s.where === 'library' ? library.get(s.file) : own[s.file] ?? (s.from ? own[s.from] : undefined);
    return { ...s, title: r?.title ?? s.title ?? s.file, licence: r?.licence ?? '', source: r?.source ?? '', credit: r?.credit ?? '' };
  });
}

export function rightsProblems(cfg, id) {
  return rightsOf(cfg, id)
    .filter((s) => !hasLicence(s.licence))
    .map((s) => `${s.where === 'library' ? s.file : `output/${id}/local/${s.file}`} (${s.use}) has no licence`);
}

// "Music: …" lines for the description, one per credited sound.
export function musicCredits(cfg, id) {
  const lines = new Set();
  for (const s of rightsOf(cfg, id)) {
    if (s.credit.trim()) lines.add(s.credit.trim());
  }
  return [...lines].map((c) => `Music: ${c}`);
}
