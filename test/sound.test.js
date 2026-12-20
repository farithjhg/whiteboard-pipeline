import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { addTrack, setTrackRights, loadLibrary, trackProblems, setRights, rightsProblems, musicCredits, soundsUsed } from '../src/music.js';
import { planSound, readSound, writeSound, soundProblems, availableTracks, describeSheet } from '../src/sound.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply, fakeUploader, words } from './helpers.js';

const brief = {
  subject: 's', summary: 's', open_questions: [],
  facts: [{ text: 'Un dato', confidence: 'high', disputed: false }],
};
const story = {
  title: 'Una historia', angle: 'a', visual_instructions: 'v', description: 'La historia.', tags: ['t'], claims_to_verify: [],
  beats: [
    { kind: 'hook', facts: ['F1'], picture: 'p1', sound: 'a slow accordion phrase', narration: words(60) },
    { kind: 'conflict', facts: [], picture: 'p2', sound: 'silence', narration: words(60) },
    { kind: 'close', facts: [], picture: 'p3', sound: 'the bed comes back', narration: words(60) },
  ],
};

// An approved three-beat story in a channel folder with a music library.
async function approvedStory(replies = []) {
  const root = tmpDir();
  const cfg = makeCfg(root, { script: { format: 'story' } });
  const ollama = fakeOllama([ollamaReply(brief), ollamaReply(story), ...replies]);
  const uploader = fakeUploader();
  const ctx = makeCtx(root, { cfg, ollama, uploader });
  const idea = ctx.store.create({ source: { title: 'Una canción', views: 1, seconds: 200, publishedAt: '2015-01-01T00:00:00Z', query: 'q' }, research: { score: 1 } });
  await P.brief(ctx);
  const b = path.join(root, 'output', idea.id, 'brief.md');
  fs.writeFileSync(b, fs.readFileSync(b, 'utf8').replaceAll('- [ ]', '- [x]'));
  await P.draft(ctx);
  P.approve(ctx, idea.id);
  return { root, cfg, ctx, id: idea.id, ollama, uploader };
}

function addFiles(root, ...names) {
  for (const n of names) {
    fs.mkdirSync(path.dirname(path.join(root, n)), { recursive: true });
    fs.writeFileSync(path.join(root, n), 'audio');
  }
}

test('music library: a track needs its file, a licence and a source', () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  addFiles(root, 'incoming/fondo.m4a', 'music/motivo.m4a');
  assert.throws(() => addTrack(cfg, path.join(root, 'incoming/fondo.m4a'), { source: 'me' }), /under what licence/);
  assert.throws(() => addTrack(cfg, path.join(root, 'incoming/fondo.m4a'), { licence: 'unknown', source: 'me' }), /under what licence/);
  assert.throws(() => addTrack(cfg, path.join(root, 'incoming/fondo.m4a'), { licence: 'own recording' }), /where it came from/);
  const t = addTrack(cfg, path.join(root, 'incoming/fondo.m4a'), { licence: 'own recording', source: 'recorded at home', moods: ['nostalgic'] });
  assert.equal(t.file, 'music/fondo.m4a', 'copied into the library folder');
  assert.ok(fs.existsSync(path.join(root, 'music/fondo.m4a')));
  addTrack(cfg, path.join(root, 'music/motivo.m4a'), { role: 'motif', licence: 'own recording', source: 'me', credit: 'Motivo: grabado por el canal' });
  assert.deepEqual(loadLibrary(cfg).tracks.map((x) => [x.file, x.role]), [['music/fondo.m4a', 'bed'], ['music/motivo.m4a', 'motif']]);
  assert.throws(() => addTrack(cfg, path.join(root, 'music/motivo.m4a'), { licence: 'x', source: 'y' }), /in the library already/);
  fs.rmSync(path.join(root, 'music/fondo.m4a'));
  assert.deepEqual(trackProblems(cfg, loadLibrary(cfg).tracks[0]), ['music/fondo.m4a is missing']);
  assert.deepEqual(trackProblems(cfg, { file: 'music/motivo.m4a', licence: '', source: '' }), ['no licence', 'no source (where it came from)']);
});

test('wbp sound: the model picks from usable tracks only; the sheet is kept unless planned again', async () => {
  const plan = { bed: 'music/fondo.m4a', opening_bed: false, beats: [
    { beat: 1, bed: true, cue: 'music/motivo.m4a', at: 'after' },
    { beat: 2, bed: false, cue: 'none', at: 'under' },
    { beat: 3, bed: true, cue: 'music/made-up.m4a', at: 'under' },
  ] };
  const { root, cfg, ctx, id, ollama } = await approvedStory([ollamaReply(plan)]);
  addFiles(root, 'music/fondo.m4a', 'music/motivo.m4a', 'music/sin-licencia.m4a');
  fs.writeFileSync(cfg.paths.library, JSON.stringify({ tracks: [
    { file: 'music/fondo.m4a', role: 'bed', moods: ['nostalgic'], licence: 'own recording', source: 'me' },
    { file: 'music/motivo.m4a', role: 'motif', licence: 'own recording', source: 'me' },
    { file: 'music/sin-licencia.m4a', role: 'bed', source: 'a video I found' },
  ] }));
  const sheet = await planSound(ctx, id);
  const call = ollama.calls.at(-1).body;
  assert.deepEqual(call.format.properties.bed.enum, ['music/fondo.m4a', 'none'], 'a track without a licence is never offered');
  assert.match(call.messages[1].content, /Beat 2 · conflict\nSound note: silence/);
  assert.deepEqual(sheet.bed, { track: 'music/fondo.m4a', volume: 0.25 });
  assert.deepEqual(sheet.beats.map((b) => [b.beat, b.bed, b.cue?.track ?? null, b.cue?.at ?? null]), [
    [1, true, 'music/motivo.m4a', 'after'], [2, false, null, null], [3, true, null, null],
  ], 'an invented track is dropped');
  assert.equal(sheet.beats[1].sound, 'silence');
  assert.deepEqual(soundProblems(cfg, id, sheet), []);
  assert.deepEqual(ctx.store.get(id).sound, { bed: 'music/fondo.m4a', cues: 1, silent: 1 });
  assert.match(describeSheet(sheet).join('\n'), /beat 2 · conflict \(no bed\)/);

  await assert.rejects(planSound(ctx, id), /may have your edits.*--again/);
  const edited = { ...sheet, beats: [...sheet.beats, { beat: 9, bed: true, cue: { track: 'music/sin-licencia.m4a', at: 'later' } }] };
  assert.deepEqual(soundProblems(cfg, id, edited), [
    'beat 9: the story has beats 1 to 3',
    'beat 9: music/sin-licencia.m4a: no licence',
    'beat 9: "at" is "under" or "after"',
  ]);
});

test('wbp sound with an empty library plans no music and asks for some', async () => {
  const { ctx, id, ollama } = await approvedStory();
  const before = ollama.calls.length;
  const sheet = await planSound(ctx, id);
  assert.equal(ollama.calls.length, before, 'no model call');
  assert.equal(sheet.bed, null);
  assert.ok(sheet.beats.every((b) => !b.cue));
  assert.match(ctx.logs.at(-1), /no usable track.*wbp music add/);
});

test('music uploaded on the job page is a bed once it has a licence', async () => {
  const { root, cfg, id } = await approvedStory();
  addFiles(root, `output/${id}/local/music.m4a`);
  assert.deepEqual(availableTracks(cfg, id).map((t) => [t.file, t.usable]), [['local/music.m4a', false]]);
  setRights(cfg, id, 'music.m4a', { licence: 'YouTube Audio Library', source: 'studio.youtube.com', credit: 'Fondo — Artista X' });
  assert.deepEqual(availableTracks(cfg, id).map((t) => [t.file, t.usable]), [['local/music.m4a', true]]);
});

test('upload: refused while a sound in the mix has no licence; the description credits the music', async () => {
  const { root, cfg, ctx, id, uploader } = await approvedStory();
  const local = path.join(root, 'output', id, 'local');
  addFiles(root, `output/${id}/local/video.mp4`, 'music/fondo.m4a', `output/${id}/local/clips/clip-1.m4a`);
  fs.writeFileSync(cfg.paths.library, JSON.stringify({ tracks: [{ file: 'music/fondo.m4a', licence: 'own recording', source: 'me', credit: 'Fondo: grabado por el canal' }] }));
  fs.writeFileSync(path.join(local, 'sounds.json'), JSON.stringify({ sounds: [
    { file: 'music/fondo.m4a', where: 'library', use: 'bed', beats: [1, 3] },
    { file: 'clips/clip-1.m4a', where: 'job', use: 'scene 2', from: 'uploads/source-1.m4a' },
  ] }));
  P.attach(ctx, id, path.join(local, 'video.mp4'));
  assert.deepEqual(await P.upload(ctx), []);
  assert.match(ctx.logs.at(-1), new RegExp(`${id}: not uploaded, output/${id}/local/clips/clip-1.m4a \\(scene 2\\) has no licence`));
  assert.equal(uploader.uploads.length, 0);

  setRights(cfg, id, 'uploads/source-1.m4a', { licence: 'bought from a library', source: 'receipt 1', credit: 'Clip — Artista Y' });
  const [done] = await P.upload(ctx);
  assert.equal(done.stage, 'uploaded');
  const desc = uploader.uploads[0].resource.snippet.description;
  assert.match(desc, /La historia\.\n\nMusic: Fondo: grabado por el canal\nMusic: Clip — Artista Y\n\n/);
});

test('a video rendered before the ledger existed is checked from its uploads', async () => {
  const { root, cfg, id } = await approvedStory();
  addFiles(root, `output/${id}/local/music.m4a`);
  assert.deepEqual(soundsUsed(cfg, id), { ledger: false, sounds: [{ file: 'music.m4a', where: 'job', use: 'bed' }] });
  assert.equal(rightsProblems(cfg, id).length, 1);
  setRights(cfg, id, 'music.m4a', { licence: 'own recording', source: 'me' });
  assert.deepEqual(rightsProblems(cfg, id), []);
  assert.deepEqual(musicCredits(cfg, id), []);
  writeSound(cfg, id, { bed: null, beats: [] });
  assert.deepEqual(readSound(cfg, id), { bed: null, beats: [] });
});

test('after a refused upload: licence the library track, or unattach, change the music and render again', async () => {
  const { root, cfg, ctx, id, uploader } = await approvedStory();
  const local = path.join(root, 'output', id, 'local');
  addFiles(root, `output/${id}/local/video.mp4`, 'music/encontrada.m4a');
  fs.writeFileSync(cfg.paths.library, JSON.stringify({ tracks: [{ file: 'music/encontrada.m4a', role: 'bed', source: 'a video I found' }] }));
  fs.writeFileSync(path.join(local, 'sounds.json'), JSON.stringify({ sounds: [{ file: 'music/encontrada.m4a', where: 'library', use: 'bed' }] }));
  P.attach(ctx, id, path.join(local, 'video.mp4'));
  assert.deepEqual(await P.upload(ctx), []);
  assert.match(ctx.logs.at(-1), new RegExp(`wbp music licence <file>.*wbp unattach ${id}`));

  // Way 1: give the track its licence where it is.
  assert.throws(() => setTrackRights(cfg, 'music/otra.m4a', { licence: 'x' }), /not in music\/library.json/);
  assert.throws(() => setTrackRights(cfg, 'music/encontrada.m4a', { licence: 'unknown' }), /under what licence/);
  const t = setTrackRights(cfg, path.join(root, 'music/encontrada.m4a'), { licence: 'bought from a music library', source: 'receipt 12', credit: 'Encontrada — Artista' });
  assert.equal(t.licence, 'bought from a music library');
  assert.deepEqual(rightsProblems(cfg, id), []);

  // Way 2: set the video aside and go back to approved.
  const back = P.unattach(ctx, id);
  assert.equal(back.stage, 'approved');
  assert.equal(back.video, null);
  assert.ok(!fs.existsSync(path.join(root, 'output', id, 'video.mp4')), 'the attached copy goes');
  assert.ok(fs.existsSync(path.join(local, 'video.mp4')), 'the render itself stays, to reuse its scenes');
  assert.throws(() => P.unattach(ctx, id), /only a rendered video/);
  assert.equal(uploader.uploads.length, 0);
});
