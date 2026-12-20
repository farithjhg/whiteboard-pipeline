// Your own files in a video, before it is made:
//   opening-voice  a recording for the opening (say, the verse sung by you),
//                  used instead of the cloned voice -> local/opening_voice.wav
//   music          background music under the whole video -> local/music.m4a
//   scene-image    a picture for one scene instead of the drawing
//                  -> local/scene_NN.png (original kept in local/uploads/)
//   clip-source    audio you may use, to cut clips from -> local/uploads/source-*.m4a
// and clips cut from a source (POST /api/jobs/:id/clips): background music,
// or music under one scene -> local/clips/*.m4a, named in scenes.json.
// Everything goes through ffmpeg into what local/render.py expects; the next
// render uses it. Only for approved jobs, and not while that job renders.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readRights, setRights, dropRights, hasLicence } from '../music.js';

const KINDS = {
  'opening-voice': /^(audio|video)\//,
  music: /^(audio|video)\//,
  'scene-image': /^image\//,
  'clip-source': /^(audio|video)\//,
};
const SOURCE = /^source-\d{8,20}$/;
const MAX = 80 * 1024 * 1024;

function ffmpeg(app, args) {
  const env = { ...process.env };
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  return new Promise((resolve, reject) => {
    const child = (app.spawn ?? spawn)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { env });
    let err = '';
    child.stderr?.on('data', (b) => (err += b.toString()));
    child.on('error', (e) => reject(new Error(`ffmpeg: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg could not read the file: ${err.trim().slice(-300) || `exit ${code}`}`))));
  });
}

const sceneFile = (n) => `scene_${String(n).padStart(2, '0')}`;

function readManifest(dir) {
  const f = path.join(dir, 'scenes.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}
function writeManifest(dir, m) {
  fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify(m, null, 2));
}

// The opening scene's narration is regenerated or replaced on the next render.
function dropOpeningAudio(dir) {
  const m = readManifest(dir);
  const sc = m?.scenes.find((s) => s.opening);
  if (sc) fs.rmSync(path.join(dir, `${sceneFile(sc.n)}.wav`), { force: true });
}

export function mediaInfo(dir) {
  const has = (f) => (fs.existsSync(path.join(dir, f)) ? `local/${f}` : null);
  const up = path.join(dir, 'uploads');
  const sources = fs.existsSync(up)
    ? fs.readdirSync(up).filter((f) => /^source-\d+\.m4a$/.test(f)).sort().reverse().map((f) => {
        const id = f.slice(0, -4);
        let name = id;
        try { name = JSON.parse(fs.readFileSync(path.join(up, `${id}.json`), 'utf8')).name || id; } catch {}
        return { id, name, url: `local/uploads/${f}` };
      })
    : [];
  return { openingVoice: has('opening_voice.wav'), music: has('music.m4a'), sources };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

export function mediaRoutes({ app, HttpError, send, jobDetail, readJson }) {
  const { cfg } = app;

  // Cut [start, end] seconds out of an uploaded source, faded and levelled.
  async function clip(req, res, id, url) {
    const body = await readJson(req);
    if (body.target !== 'music' && body.target !== 'scene') throw new HttpError(400, 'target is "music" or "scene"');
    const kind = body.target === 'music' ? 'music' : 'scene-image';
    const n = body.target === 'scene' ? Number(body.n) : null;
    const { job, dir } = target(id, { searchParams: new URLSearchParams(n ? { n: String(n) } : {}) }, kind);
    if (!SOURCE.test(body.source ?? '')) throw new HttpError(400, 'Pick an uploaded source');
    const src = path.join(dir, 'uploads', `${body.source}.m4a`);
    if (!fs.existsSync(src)) throw new HttpError(404, 'That source is gone; upload it again');
    const start = num(body.start), end = num(body.end);
    if (!(start >= 0) || !(end > start)) throw new HttpError(400, 'The end must come after the start');
    const len = end - start;
    if (len < 0.5) throw new HttpError(400, 'The clip is under half a second');
    if (len > 900) throw new HttpError(400, 'The clip is over 15 minutes');
    const fadeIn = Math.min(0.4, len / 4), fadeOut = Math.min(0.8, len / 4);
    const af = `afade=t=in:d=${fadeIn},afade=t=out:st=${(len - fadeOut).toFixed(2)}:d=${fadeOut},loudnorm=I=-16:TP=-2`;
    const cut = ['-ss', start.toFixed(2), '-t', len.toFixed(2), '-i', src, '-vn', '-ac', '2', '-ar', '44100', '-af', af, '-c:a', 'aac', '-b:a', '192k'];
    if (body.target === 'music') {
      await ffmpeg(app, [...cut, path.join(dir, 'music.m4a')]);
      // The clip is covered by its source's licence, or by none.
      const r = readRights(cfg, id)[`uploads/${body.source}.m4a`];
      if (r) setRights(cfg, id, 'music.m4a', r);
      else dropRights(cfg, id, 'music.m4a');
    } else {
      const vol = num(body.volume);
      const volume = vol >= 0.05 && vol <= 1 ? vol : 0.5;
      const m = readManifest(dir);
      const sc = m.scenes.find((s) => s.n === n);
      const file = `clips/clip-${Date.now()}.m4a`;
      fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
      await ffmpeg(app, [...cut, path.join(dir, file)]);
      if (sc.clip) fs.rmSync(path.join(dir, sc.clip.file), { force: true });
      sc.clip = { file, source: body.source, start, end, volume };
      writeManifest(dir, m);
    }
    return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id))), true;
  }

  function target(id, url, kindOverride) {
    const job = app.ctx().store.get(id);
    if (job.stage !== 'approved') throw new HttpError(409, `${id} is ${job.stage}; add your files after approving and before using the video`);
    const busy = app.tasks.running('render');
    if (busy?.jobId === id) throw new HttpError(409, 'This video is rendering; stop it first');
    const kind = kindOverride ?? url.searchParams.get('kind');
    if (!KINDS[kind]) throw new HttpError(400, `kind must be one of ${Object.keys(KINDS).join(', ')}`);
    const dir = path.join(cfg.paths.output, id, 'local');
    let n = null;
    if (kind === 'scene-image') {
      n = Number(url.searchParams.get('n'));
      const m = readManifest(dir);
      if (!m?.scenes.some((s) => s.n === n)) throw new HttpError(400, 'No such scene; render once so the scenes exist');
    }
    return { job, kind, dir, n };
  }

  // A licence given with an upload; a new file without one has none.
  function rightsFrom(url, id, file) {
    const q = (k) => String(url.searchParams.get(k) ?? '').trim();
    if (hasLicence(q('licence'))) setRights(cfg, id, file, { licence: q('licence'), source: q('source'), credit: q('credit') });
    else dropRights(cfg, id, file);
  }

  return async function route(req, res, pathname, url) {
    const r = /^\/api\/jobs\/([A-Za-z0-9_-]{1,64})\/rights$/.exec(pathname);
    if (r && req.method === 'PUT') {
      const job = app.ctx().store.get(r[1]);
      if (!['approved', 'rendered'].includes(job.stage)) throw new HttpError(409, `${job.id} is ${job.stage}`);
      const body = await readJson(req);
      const file = String(body.file ?? '');
      if (file !== 'music.m4a' && !/^uploads\/source-\d{8,20}\.m4a$/.test(file)) throw new HttpError(400, 'file is music.m4a or an uploaded source');
      if (!fs.existsSync(path.join(cfg.paths.output, job.id, 'local', file))) throw new HttpError(404, `No ${file} for this video`);
      if (!hasLicence(body.licence)) throw new HttpError(400, 'Say under what licence you may use it');
      if (!String(body.source ?? '').trim()) throw new HttpError(400, 'Say where it came from');
      setRights(cfg, job.id, file, { licence: String(body.licence).trim(), source: String(body.source).trim(), credit: String(body.credit ?? '').trim() });
      return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id))), true;
    }
    const c = /^\/api\/jobs\/([A-Za-z0-9_-]{1,64})\/clips$/.exec(pathname);
    if (c && req.method === 'POST') return clip(req, res, c[1], url);
    if (c && req.method === 'DELETE') {
      const { job, dir } = target(c[1], url, 'scene-image');
      const n = Number(url.searchParams.get('n'));
      const m = readManifest(dir);
      const sc = m.scenes.find((s) => s.n === n);
      if (sc?.clip) {
        fs.rmSync(path.join(dir, sc.clip.file), { force: true });
        delete sc.clip;
        writeManifest(dir, m);
      }
      return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id))), true;
    }
    const g = /^\/api\/jobs\/([A-Za-z0-9_-]{1,64})\/media$/.exec(pathname);
    if (!g) return false;

    if (req.method === 'POST') {
      const { job, kind, dir, n } = target(g[1], url);
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!KINDS[kind].test(type) && type !== 'application/octet-stream') throw new HttpError(415, kind === 'scene-image' ? 'Send an image' : 'Send an audio file');
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX) throw new HttpError(413, 'The file is over 80 MB');
        chunks.push(c);
      }
      if (size < 500) throw new HttpError(400, 'The file is empty');
      const ext = /^[a-z0-9]{1,5}$/.test(url.searchParams.get('ext') ?? '') ? url.searchParams.get('ext') : 'bin';
      const uploads = path.join(dir, 'uploads');
      fs.mkdirSync(uploads, { recursive: true });
      const stamp = String(Date.now());
      const stem = kind === 'scene-image' ? sceneFile(n) : kind === 'clip-source' ? `source-${stamp}-original` : kind;
      const original = path.join(uploads, `${stem}.${ext}`);
      fs.writeFileSync(original, Buffer.concat(chunks));

      if (kind === 'opening-voice') {
        // Same format and level as the narration, so it doesn't jump out.
        await ffmpeg(app, ['-i', original, '-ac', '1', '-ar', '24000', '-af', 'loudnorm=I=-23:TP=-3:LRA=11', '-c:a', 'pcm_s16le', path.join(dir, 'opening_voice.wav')]);
        dropOpeningAudio(dir);
      } else if (kind === 'clip-source') {
        // Something every browser plays, to pick the start and end by ear.
        await ffmpeg(app, ['-i', original, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', '192k', path.join(uploads, `source-${stamp}.m4a`)]);
        const name = String(url.searchParams.get('name') ?? '').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 80);
        fs.writeFileSync(path.join(uploads, `source-${stamp}.json`), JSON.stringify({ name: name || `Audio ${stamp}` }));
        rightsFrom(url, job.id, `uploads/source-${stamp}.m4a`);
      } else if (kind === 'music') {
        await ffmpeg(app, ['-i', original, '-vn', '-ac', '2', '-ar', '44100', '-af', 'loudnorm=I=-16:TP=-2', '-c:a', 'aac', '-b:a', '192k', path.join(dir, 'music.m4a')]);
        rightsFrom(url, job.id, 'music.m4a');
      } else {
        // On a white 1280x720 board, whole picture visible.
        await ffmpeg(app, ['-i', original, '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:white', path.join(dir, `${sceneFile(n)}.png`)]);
        const m = readManifest(dir);
        const sc = m.scenes.find((s) => s.n === n);
        sc.check = { passed: true, source: 'upload', attempts: 0 };
        writeManifest(dir, m);
      }
      return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id))), true;
    }

    if (req.method === 'DELETE') {
      const { job, kind, dir, n } = target(g[1], url);
      if (kind === 'opening-voice') {
        fs.rmSync(path.join(dir, 'opening_voice.wav'), { force: true });
        dropOpeningAudio(dir); // the cloned voice speaks it again
      } else if (kind === 'music') {
        fs.rmSync(path.join(dir, 'music.m4a'), { force: true });
        dropRights(cfg, job.id, 'music.m4a');
      } else {
        // Back to a generated drawing on the next render.
        fs.rmSync(path.join(dir, `${sceneFile(n)}.png`), { force: true });
        const m = readManifest(dir);
        m.scenes.find((s) => s.n === n).check = null;
        writeManifest(dir, m);
      }
      return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id))), true;
    }
    return false;
  };
}
