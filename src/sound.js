// Stage 4: the cue sheet. Which music plays under each beat of an approved
// story, planned from the beats' "Sound:" lines and the channel's library,
// then adjusted by ear. local/render.py mixes from it.
//
// output/<id>/sound.json
//   { "bed": { "track": "music/fondo.m4a", "volume": 0.25 } | null,
//     "opening": { "bed": false },                 // under the recited verse
//     "beats": [ { "beat": 1, "kind": "hook", "sound": "<the Sound: line>",
//                  "bed": true,                    // false: the bed drops out
//                  "cue": { "track": "music/motivo.m4a", "at": "under" | "after", "volume": 0.6 } | null } ],
//     "planned": { "by": "<model>", "at": "<iso time>" } }
//
// "under" plays the cue from the start of the beat, under its narration.
// "after" holds the picture at the end of the beat and plays the cue alone,
// up to sound.interludeMax seconds: a melody between two beats.

import fs from 'node:fs';
import path from 'node:path';
import { askOllama } from './scriptwriter.js';
import { fromMarkdown } from './review.js';
import { loadLibrary, trackProblems, readRights, hasLicence } from './music.js';

const JOB_MUSIC = 'local/music.m4a';

const soundFile = (cfg, id) => path.join(cfg.paths.output, id, 'sound.json');

export function readSound(cfg, id) {
  const f = soundFile(cfg, id);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

export function writeSound(cfg, id, sheet) {
  fs.writeFileSync(soundFile(cfg, id), JSON.stringify(sheet, null, 2) + '\n');
  return sheet;
}

function readStory(cfg, id) {
  const md = path.join(cfg.paths.output, id, 'script.md');
  if (!fs.existsSync(md)) throw new Error(`No output/${id}/script.md`);
  return fromMarkdown(fs.readFileSync(md, 'utf8'));
}

export const storyBeats = (cfg, id) => readStory(cfg, id).beats ?? null;

// Every track a cue may name: the library's, plus music uploaded on the
// job's page in wbp ui. `usable` is false while a track has a problem.
export function availableTracks(cfg, id) {
  const out = loadLibrary(cfg).tracks.map((t) => {
    const problems = trackProblems(cfg, t);
    return { ...t, problems, usable: !problems.length };
  });
  if (fs.existsSync(path.join(cfg.paths.output, id, JOB_MUSIC))) {
    const r = readRights(cfg, id)['music.m4a'] ?? {};
    const problems = hasLicence(r.licence) ? [] : ['no licence (give it one on the job page)'];
    out.push({ file: JOB_MUSIC, title: 'Music uploaded for this video', role: 'bed', moods: [], licence: r.licence ?? '', source: r.source ?? '', credit: r.credit ?? '', problems, usable: !problems.length });
  }
  return out;
}

// What stops the sheet from being used; [] when it is fine.
export function soundProblems(cfg, id, sheet, beats = storyBeats(cfg, id)) {
  const out = [];
  const tracks = new Map(availableTracks(cfg, id).map((t) => [t.file, t]));
  const check = (where, track) => {
    const t = tracks.get(track);
    if (!t) out.push(`${where}: ${track} is not in the library`);
    else if (!t.usable) out.push(`${where}: ${track}: ${t.problems.join(', ')}`);
  };
  const vol = (where, v) => {
    if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 1)) out.push(`${where}: volume is a number from 0 to 1`);
  };
  if (sheet.bed) {
    check('bed', sheet.bed.track);
    vol('bed', sheet.bed.volume);
  }
  const n = beats?.length ?? 0;
  const seen = new Set();
  for (const b of sheet.beats ?? []) {
    const where = `beat ${b.beat}`;
    if (!Number.isInteger(b.beat) || b.beat < 1 || b.beat > n) out.push(`${where}: the story has beats 1 to ${n}`);
    if (seen.has(b.beat)) out.push(`${where} is listed twice`);
    seen.add(b.beat);
    if (b.cue) {
      check(where, b.cue.track);
      if (!['under', 'after'].includes(b.cue.at)) out.push(`${where}: "at" is "under" or "after"`);
      vol(where, b.cue.volume);
    }
  }
  return out;
}

const SYSTEM = `You are the music editor of a storytelling channel. For each beat of a story you decide what the listener hears besides the narrator, using only the tracks you are given. Less is more: the narrator carries the story; music supports it and never competes. Silence is a choice: a beat whose sound note asks for silence, or for the music to drop out, gets no bed. Use a motif at most two or three times in a video, where the story turns or ends. Never invent a track.`;

function planPrompt(beats, tracks, opening) {
  const list = tracks.map((t) => `- ${t.file} · ${t.role}${t.moods.length ? ` · ${t.moods.join(', ')}` : ''} · "${t.title}"`).join('\n');
  const story = beats
    .map((b, i) => `Beat ${i + 1} · ${b.kind || 'beat'}\nSound note: ${b.sound || '(none)'}\nNarration starts: ${b.narration.split(/\s+/).slice(0, 25).join(' ')}…`)
    .join('\n\n');
  return `Tracks you may use:\n${list}\n\nThe story's beats:\n\n${story}\n\n${opening ? 'A recited verse of the song comes right after the first beat. Say whether the bed keeps playing under it (opening_bed).\n\n' : ''}Choose:
- bed: one track with role "bed" that plays under the narration, or "none".
- for every beat: bed (true: the bed plays under it; false: it drops out), cue (a motif or sting for this beat, or "none"), at ("under": from the start of the beat under the narration; "after": alone in a pause after the beat's last words).`;
}

function schemaFor(tracks, n) {
  const beds = tracks.filter((t) => t.role === 'bed').map((t) => t.file);
  const cues = tracks.map((t) => t.file);
  return {
    type: 'object',
    properties: {
      bed: { type: 'string', enum: [...beds, 'none'] },
      opening_bed: { type: 'boolean' },
      beats: {
        type: 'array',
        minItems: n,
        maxItems: n,
        items: {
          type: 'object',
          properties: { beat: { type: 'integer' }, bed: { type: 'boolean' }, cue: { type: 'string', enum: [...cues, 'none'] }, at: { type: 'string', enum: ['under', 'after'] } },
          required: ['beat', 'bed', 'cue', 'at'],
        },
      },
    },
    required: ['bed', 'opening_bed', 'beats'],
  };
}

// The model's answer as a sheet: unknown tracks dropped, every beat present.
export function sheetFromPlan(plan, beats, tracks, s) {
  const files = new Set(tracks.map((t) => t.file));
  const beds = new Set(tracks.filter((t) => t.role === 'bed').map((t) => t.file));
  const byBeat = new Map((plan.beats ?? []).map((b) => [b.beat, b]));
  return {
    bed: beds.has(plan.bed) ? { track: plan.bed, volume: s.bedVolume } : null,
    opening: { bed: Boolean(plan.opening_bed) },
    beats: beats.map((bt, i) => {
      const p = byBeat.get(i + 1) ?? {};
      const cue = files.has(p.cue) ? { track: p.cue, at: p.at === 'after' ? 'after' : 'under', volume: s.cueVolume } : null;
      return { beat: i + 1, kind: bt.kind, sound: bt.sound, bed: p.bed !== false, cue };
    }),
  };
}

export async function planSound(ctx, id, { again = false } = {}) {
  const { cfg, store, log } = ctx;
  const job = store.get(id);
  if (job.stage !== 'approved') throw new Error(`${id} is ${job.stage}; plan the sound of an approved story`);
  if (readSound(cfg, id) && !again) throw new Error(`output/${id}/sound.json exists (it may have your edits). Edit it, or plan again with: wbp sound ${id} --again`);
  const story = readStory(cfg, id);
  const beats = story.beats;
  if (!beats) throw new Error(`${id} is an explainer script without beats; give it music on its page in wbp ui instead`);
  const tracks = availableTracks(cfg, id).filter((t) => t.usable);
  const opening = Boolean(story.opening?.verse.length);
  let plan = { bed: 'none', opening_bed: false, beats: [] };
  let by = null;
  if (!tracks.length) {
    log(`${id}: the music library has no usable track, so the plan has no music. Add some: wbp music add <file> --licence … --source …`);
  } else {
    const s = cfg.script;
    const res = await askOllama({ fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch, s, prompt: planPrompt(beats, tracks, opening), system: SYSTEM, schema: schemaFor(tracks, beats.length), temperature: 0.3, agent: 'music planner', what: `${beats.length} beats` });
    try {
      plan = JSON.parse(res.text);
    } catch {
      throw new Error(`${s.ollamaModel} did not answer with a cue sheet; try again`);
    }
    by = s.ollamaModel;
  }
  const sheet = { ...sheetFromPlan(plan, beats, tracks, cfg.sound), planned: { by, at: new Date(ctx.now()).toISOString() } };
  writeSound(cfg, id, sheet);
  store.update(id, { sound: summarize(sheet) }, 'sound planned');
  return sheet;
}

export function summarize(sheet) {
  return {
    bed: sheet.bed?.track ?? null,
    cues: (sheet.beats ?? []).filter((b) => b.cue).length,
    silent: (sheet.beats ?? []).filter((b) => !b.bed).length,
  };
}

// The sheet as lines for the terminal.
export function describeSheet(sheet) {
  const lines = [`bed: ${sheet.bed ? `${sheet.bed.track} at ${sheet.bed.volume}` : 'none'}`];
  if (sheet.opening) lines.push(`verse: ${sheet.opening.bed ? 'bed plays under it' : 'bed drops out'}`);
  for (const b of sheet.beats ?? []) {
    const cue = b.cue ? `  + ${b.cue.track} ${b.cue.at === 'after' ? 'after the beat' : 'under it'} at ${b.cue.volume}` : '';
    lines.push(`beat ${b.beat} ${b.kind ? `· ${b.kind} ` : ''}${b.bed ? '' : '(no bed)'}${cue}${b.sound ? `   — ${b.sound}` : ''}`);
  }
  return lines;
}
