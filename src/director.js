// The director: render, check, send what failed back to the agent that made
// it, and again, until the final check passes or nothing more can be fixed.
//
// The models are local, so a retry costs time, not money. What the director
// can fix on its own:
//   - a scene whose voice the listener heard wrong (a word skipped, changed or
//     added): its recording is deleted and the narrator speaks it again from
//     new seeds, with more takes to choose from;
//   - a scene whose drawing failed (a character drawn twice or not as cast, a
//     drawing that never passed its check): the art director rewrites it with
//     the reviewer's words as the note, and it is drawn again.
// After the first round, only the redrawn scenes' characters are looked at
// again (the slow part: half a minute each); voices are always heard in full.
// Everything else (loudness, a video shorter than its scenes, things marked
// "listen" or "look") is left for the person, with the review.
//
// It never approves, attaches or uploads: watching the video stays a person's job.
import fs from 'node:fs';
import path from 'node:path';
import { runRender } from './renderer.js';
import { runCheck, readReview } from './check.js';

const NEVER_PASSED = /never passed its check/;

// What can be sent back from one review: {voice: {n: [why]}, picture: {n: note}, left: [problem]}.
export function triage(review, manifest, { ownOpening = false, recording = false } = {}) {
  const scenes = new Map((manifest?.scenes ?? []).map((sc) => [sc.n, sc]));
  const voice = {};
  const picture = {};
  const left = [];
  for (const p of review?.problems ?? []) {
    const sc = p.scene == null ? null : scenes.get(p.scene);
    // A recording (wbp from-audio) is the person's own voice: nobody speaks it again.
    if (sc && p.area === 'voice' && p.severity === 'fix' && !recording && !(sc.opening && ownOpening)) {
      (voice[p.scene] ??= []).push(p.text);
    } else if (sc && p.area === 'picture' && !sc.opening && (p.severity === 'fix' || NEVER_PASSED.test(p.text))) {
      picture[p.scene] = picture[p.scene] ? `${picture[p.scene]}; ${p.text}` : p.text;
    } else if (p.severity === 'fix') {
      left.push(p);
    }
  }
  return { voice, picture, left };
}

const describe = (p) => `${p.scene ? `scene ${p.scene}` : 'video'}: ${p.text}`;

// rounds: how many times what failed is sent back. render and check are the
// two steps (injected in tests); log gets one line per decision.
export async function produce({ cfg, id, rounds = 3, log = console.log, render, check }) {
  const work = path.join(cfg.paths.output, id, 'local');
  const manifestFile = path.join(work, 'scenes.json');
  const history = [];
  let changed = null; // scenes redrawn in the last round, the only ones looked at again; null: all of them

  if (!fs.existsSync(path.join(work, 'video.mp4')) || !fs.existsSync(manifestFile)) {
    log('Director: no video yet; rendering it first.');
    await render({});
  }

  for (let round = 1; ; round++) {
    log(`Director: round ${round}, the final check.`);
    const review = (await check({ only: changed })) ?? readReview(cfg, id);
    if (!review) throw new Error('The check wrote no review.json');
    if (review.passed) {
      log(`Director: it passes${round > 1 ? ` after ${round - 1} round(s) of fixes` : ''}. Watch it, then "Use this video".`);
      return { passed: true, rounds: round - 1, history, review };
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const ownOpening = fs.existsSync(path.join(work, 'opening_voice.wav'));
    const recording = fs.existsSync(path.join(cfg.paths.output, id, 'narration.json'));
    const { voice, picture, left } = triage(review, manifest, { ownOpening, recording });
    const sendBack = Object.keys(voice).length + Object.keys(picture).length;
    for (const p of left) log(`  for you: ${describe(p)}`);
    if (!sendBack) {
      log(`Director: nothing left that the agents can fix; ${left.length} thing(s) need you (above, and in the review).`);
      return { passed: false, rounds: round - 1, history, review };
    }
    if (round > rounds) {
      log(`Director: still failing after ${rounds} round(s): scene(s) ${[...new Set([...Object.keys(voice), ...Object.keys(picture)])].join(', ')}. Look at them, or press Improve with a note.`);
      return { passed: false, rounds: rounds, history, review };
    }

    for (const sc of manifest.scenes) {
      if (!voice[sc.n]) continue;
      sc.voice_retry = (sc.voice_retry ?? 0) + 1;
      fs.rmSync(path.join(work, `scene_${String(sc.n).padStart(2, '0')}.wav`), { force: true });
      log(`  narrator, scene ${sc.n} again (retry ${sc.voice_retry}): ${voice[sc.n].join('; ')}`);
    }
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    for (const [n, note] of Object.entries(picture)) log(`  art director, scene ${n}: ${note}`);
    history.push({ round, voice: Object.keys(voice).map(Number), picture: Object.keys(picture).map(Number) });
    changed = Object.keys(picture).map(Number);
    await render({ improveNotes: picture });
  }
}

// The steps for real: render.py and review_video.py, for wbp ui (append) or a terminal.
export function directorSteps(cfg, id, { append, task, spawnImpl, voice = null } = {}) {
  return {
    render: (opts) => runRender(cfg, id, { append, task, spawnImpl, voice, ...opts }),
    check: ({ only = null } = {}) => runCheck(cfg, id, { only, append, task, spawnImpl }),
  };
}
