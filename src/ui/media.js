// Your own files in a video, before it is made:
//   opening-voice  a recording for the opening (say, the verse sung by you),
//                  used instead of the cloned voice -> local/opening_voice.wav
//   music          background music under the whole video -> local/music.m4a
//   scene-image    a picture for one scene instead of the drawing
//                  -> local/scene_NN.png (original kept in local/uploads/)
// Everything goes through ffmpeg into what local/render.py expects; the next
// render uses it. Only for approved jobs, and not while that job renders.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const KINDS = {
  'opening-voice': /^(audio|video)\//,
  music: /^(audio|video)\//,
  'scene-image': /^image\//,
};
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
  return { openingVoice: has('opening_voice.wav'), music: has('music.m4a') };
}

export function mediaRoutes({ app, HttpError, send, jobDetail }) {
  const { cfg } = app;

  function target(id, url) {
    const job = app.ctx().store.get(id);
    if (job.stage !== 'approved') throw new HttpError(409, `${id} is ${job.stage}; add your files after approving and before using the video`);
    const busy = app.tasks.running('render');
    if (busy?.jobId === id) throw new HttpError(409, 'This video is rendering; stop it first');
    const kind = url.searchParams.get('kind');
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

  return async function route(req, res, pathname, url) {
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
      const original = path.join(uploads, `${kind === 'scene-image' ? sceneFile(n) : kind}.${ext}`);
      fs.writeFileSync(original, Buffer.concat(chunks));

      if (kind === 'opening-voice') {
        // Same format and level as the narration, so it doesn't jump out.
        await ffmpeg(app, ['-i', original, '-ac', '1', '-ar', '24000', '-af', 'loudnorm=I=-23:TP=-3:LRA=11', '-c:a', 'pcm_s16le', path.join(dir, 'opening_voice.wav')]);
        dropOpeningAudio(dir);
      } else if (kind === 'music') {
        await ffmpeg(app, ['-i', original, '-vn', '-ac', '2', '-ar', '44100', '-af', 'loudnorm=I=-16:TP=-2', '-c:a', 'aac', '-b:a', '192k', path.join(dir, 'music.m4a')]);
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
