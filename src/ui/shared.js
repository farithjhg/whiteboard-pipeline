// What the page and the assistant both need: the action list and the view of
// one job (its script.md and, after a local render, every scene).
import fs from 'node:fs';
import path from 'node:path';
import { fromMarkdown } from '../review.js';
import { briefFromMarkdown, briefProblems } from '../brief.js';
import { mediaInfo } from './media.js';
import { voiceLabel } from '../renderer.js';
import { readRights, rightsProblems } from '../music.js';
import { readSound, availableTracks, soundProblems } from '../sound.js';
import { listSources } from '../sources.js';

// ---- what the page shows for one job ----

export function jobDetail(cfg, job) {
  const dir = path.join(cfg.paths.output, job.id);
  const md = path.join(dir, 'script.md');
  const out = { job, scriptMd: null, parsed: null, parseError: null, briefMd: null, brief: null, briefProblems: null, local: null, media: mediaInfo(path.join(dir, 'local')),
    // Who narrates it, and whether there is a narrator to choose (a video
    // from a recording is the person's own voice).
    voice: { chosen: job.voice ?? null, label: voiceLabel(cfg, job.voice ?? null), recording: fs.existsSync(path.join(dir, 'narration.json')) } };
  const briefFile = path.join(dir, 'brief.md');
  if (fs.existsSync(briefFile)) {
    out.briefMd = fs.readFileSync(briefFile, 'utf8');
    try {
      out.brief = briefFromMarkdown(out.briefMd);
      out.briefProblems = briefProblems(out.brief, cfg.story);
    } catch (err) {
      out.parseError = err.message;
    }
  }
  if (fs.existsSync(md)) {
    out.scriptMd = fs.readFileSync(md, 'utf8');
    try {
      out.parsed = fromMarkdown(out.scriptMd);
    } catch (err) {
      out.parseError = err.message;
    }
  }
  const scenesFile = path.join(dir, 'local', 'scenes.json');
  if (fs.existsSync(scenesFile)) {
    try {
      const m = JSON.parse(fs.readFileSync(scenesFile, 'utf8'));
      out.local = {
        video: fs.existsSync(path.join(dir, 'local', 'video.mp4')) ? `local/video.mp4` : null,
        cast: m.cast ?? null,
        scenes: m.scenes.map((s) => {
          const png = `local/scene_${String(s.n).padStart(2, '0')}.png`;
          return { n: s.n, narration: s.narration, drawing: s.drawing, image: fs.existsSync(path.join(dir, png)) ? png : null, check: s.check, clip: s.clip ?? null, cast: s.cast ?? [], rewrites: s.rewrites?.length ?? 0, hand: !!s.hand, fixes: s.fixes ?? [], tries: (s.tries ?? []).filter((t) => fs.existsSync(path.join(dir, 'local', t.file))).map((t) => ({ file: t.file, why: t.why, passed: t.passed, current: t.file === s.check?.file || t.seed === s.check?.seed })), before: fs.existsSync(path.join(dir, png.replace(/\.png$/, '.before.png'))) };
        }),
      };
    } catch {}
  }
  // Sources the brief is drawn from: shown before and while it is checked.
  if (['idea', 'briefed'].includes(job.stage)) {
    out.sources = listSources(cfg, job.id).map(({ text, ...x }) => ({ ...x, chars: text.length, preview: text.slice(0, 280) }));
    out.wikipedia = cfg.sources?.wikipedia ?? null;
  }
  // What the proofreader and the final reviewer found, if they ran.
  for (const [key, file] of [['proofread', path.join(dir, 'proofread.json')], ['review', path.join(dir, 'local', 'review.json')]]) {
    try { out[key] = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { out[key] = null; }
  }
  out.rights = readRights(cfg, job.id);
  if (out.parsed?.beats && ['approved', 'rendered', 'uploaded'].includes(job.stage)) {
    try {
      const sheet = readSound(cfg, job.id);
      const tracks = availableTracks(cfg, job.id);
      out.sound = { sheet, tracks, problems: sheet ? soundProblems(cfg, job.id, sheet, out.parsed.beats) : [] };
    } catch (err) {
      out.sound = { sheet: null, tracks: [], problems: [err.message] };
    }
  }
  if (job.stage === 'rendered') out.rightsProblems = rightsProblems(cfg, job.id);
  return out;
}

// ---- actions, shared by the buttons and the assistant's proposals ----

export const ACTIONS = {
  research: { label: 'Find topics', needsId: false },
  topic: { label: 'Research a topic on the web', needsId: false },
  websources: { label: 'Find more on the web', needsId: true },
  gaps: { label: 'Fill the gaps', needsId: true },
  brief: { label: 'Write fact brief', needsId: true },
  rebrief: { label: 'Write the brief again', needsId: true },
  wikipedia: { label: 'Look it up on Wikipedia', needsId: true },
  draft: { label: 'Write script', needsId: true },
  approve: { label: 'Approve script', needsId: true },
  reject: { label: 'Reject', needsId: true },
  proofread: { label: 'Proofread the script', needsId: true },
  sound: { label: 'Plan the music', needsId: true },
  check: { label: 'Check the video', needsId: true },
  render: { label: 'Render video', needsId: true },
  produce: { label: 'Direct: render, check and fix until it passes', needsId: true },
  attach: { label: 'Use this video', needsId: true },
  unattach: { label: 'Change and render again', needsId: true },
  upload: { label: 'Upload to YouTube', needsId: true },
  retry: { label: 'Retry', needsId: true },
};

