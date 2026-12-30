#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig, need } from './config.js';
import { context } from './context.js';
import { authorize } from './youtube.js';
import * as P from './pipeline.js';
import { loadLibrary, trackProblems, addTrack, setTrackRights, setRights, rightsOf, hasLicence } from './music.js';
import { nicheReport, exploreNiches, adoptNiche } from './niches.js';
import { planSound, readSound, describeSheet, soundProblems } from './sound.js';
import { listSources, addSource, removeSource } from './sources.js';
import { proofread, describeReport } from './proofread.js';
import { runCheck } from './check.js';
import { produce, directorSteps } from './director.js';
import { fromAudio } from './fromAudio.js';

const HELP = `wbp: whiteboard video pipeline

  wbp init                         write wbp.config.json, .env.example and channel.example.json here
  wbp niches                       the channel's niches and how each is doing
  wbp niches --explore "<seed>" [--max-searches N]
                                   propose niches around a seed and measure them on YouTube (data/niches.json)
  wbp niches --adopt "<name>"      add a niche from that report to channel.json
  wbp research [--niche "<name>"] [--query "..."]
                                   find ideas in every niche (or one)
  wbp ideas [--niche "<name>"]     list ideas by score
  wbp source <id>                  the sources a story's brief is drawn from
  wbp source <id> --file f.txt --label "…" [--url u]
                                   add a passage you trust (or pipe it in: … | wbp source <id> --label "…")
  wbp source <id> --wikipedia ["Exact title"]
                                   add the Wikipedia article about the idea (or that article)
  wbp source <id> --remove S2      drop a source
  wbp brief [ids...] [--top N] [--again]
                                   story format: list the facts to check for an idea (brief.md);
                                   --again writes a briefed job's brief once more (old one: brief.prev.md)
  wbp draft [ids...] [--top N]     write scripts (stories: from checked briefs) with the local model
  wbp review                       list briefs and scripts waiting for you
  wbp approve <id> [--force]       accept output/<id>/script.md as edited
  wbp proofread <id> [--apply]     the copy editor: spelling, accents and words the voice will say wrong;
                                   --apply corrects script.md and teaches the voice (voice/pronunciation.json)
  wbp reject <id> [reason]         drop an idea or script
  wbp music                        the music library (music/library.json) and what each track lacks
  wbp music add <file> --licence "…" --source "…" [--title "…"] [--role bed|motif|sting]
                [--mood m]... [--credit "…"]   add a track the channel may use
  wbp music licence <file> --licence "…" [--source "…"] [--credit "…"]
                                   give a library track its licence, or correct it
  wbp sound <id> [--again]         plan the music of an approved story, beat by beat (sound.json)
  wbp rights <id> <file> --licence "…" --source "…" [--credit "…"]
                                   the licence of a file uploaded for one video (e.g. music.m4a)
  wbp topic "<subject>"            research a subject you name on the web (BRAVE_SEARCH_API_KEY, SERPER_API_KEY or SERPAPI_API_KEY in .env):
                                   the best pages become the new idea's sources; draft it next
  wbp from-audio <file> [--title "…"] [--lang en]
                                   a video from a recording (podcast, talk, your narration): Whisper writes it
                                   down as the script, the editor titles it; approve it, then render: the
                                   recording is the voice, cut into scenes, and each scene is drawn
  wbp render                       list approved scripts and the command that renders each
  wbp check <id> [--no-vision]     the final reviewer: hears every scene back, measures the sound,
                                   looks at the characters again (output/<id>/local/review.json)
  wbp produce <id> [--rounds N]    the director: render, check, send failed voices and drawings back to
                                   their agent, until the check passes (default 3 rounds); never attaches
  wbp attach <id> [video.mp4]      use a rendered video (default: output/<id>/local/video.mp4)
  wbp unattach <id>                set a rendered video aside, back to approved, to change and render again
  wbp auth-youtube                 sign in to the YouTube channel (once)
  wbp upload [--limit N]           upload rendered videos (private or scheduled)
  wbp run [--brief N] [--draft N]  upload rendered videos (and optionally brief/draft N); for cron
  wbp ui [--port N] [--only]       open every channel in the browser (--only: just this folder's)
  wbp status                       every job and its stage
  wbp retry <id>                   put a failed job back where it failed
`;

function table(rows) {
  for (const j of rows) {
    const title = j.script?.title ?? j.source?.title ?? '';
    const extra = j.stage === 'failed' ? `  ! ${j.failedStage}: ${j.lastError}` : j.youtube?.url ? `  ${j.youtube.url}` : '';
    console.log(`${j.id}  ${j.stage.padEnd(9)}  ${title.slice(0, 60)}${extra}`);
  }
}

async function main(argv) {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      query: { type: 'string', multiple: true },
      top: { type: 'string' },
      limit: { type: 'string' },
      draft: { type: 'string' },
      brief: { type: 'string' },
      force: { type: 'boolean' },
      port: { type: 'string' },
      again: { type: 'boolean' },
      niche: { type: 'string' },
      explore: { type: 'string' },
      adopt: { type: 'string' },
      'max-searches': { type: 'string' },
      licence: { type: 'string' },
      license: { type: 'string' },
      source: { type: 'string' },
      title: { type: 'string' },
      role: { type: 'string' },
      mood: { type: 'string', multiple: true },
      credit: { type: 'string' },
      'no-open': { type: 'boolean' },
      file: { type: 'string' },
      label: { type: 'string' },
      url: { type: 'string' },
      wikipedia: { type: 'string' },
      remove: { type: 'string' },
      apply: { type: 'boolean' },
      'no-vision': { type: 'boolean' },
      rounds: { type: 'string' },
      lang: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...args] = positionals;
  if (!cmd || o.help) return console.log(HELP);
  const num = (v) => (v === undefined ? undefined : Number(v));

  if (cmd === 'init') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const [from, to] of [['config.example.json', 'wbp.config.json'], ['.env.example', '.env.example'], ['channel.example.json', 'channel.example.json']]) {
      if (fs.existsSync(to)) {
        console.log(`${to} already exists; left as is`);
        continue;
      }
      fs.copyFileSync(path.join(here, '..', from), to);
      console.log(`wrote ${to}`);
    }
    return;
  }

  const cfg = loadConfig();
  const ctx = context(cfg);
  const { store } = ctx;
  if (!cfg.review.required && ['draft', 'run'].includes(cmd)) {
    console.warn('Warning: review.required is false, so scripts are approved unread. YouTube treats unreviewed mass-produced AI video as spam.');
  }

  switch (cmd) {
    case 'niches': {
      if (o.adopt) {
        const n = adoptNiche(cfg, o.adopt);
        return console.log(`channel.json: added the niche "${n.name}" (${n.mode}; searches: ${n.queries.join(', ')}). Find its ideas: wbp research --niche "${n.name}"`);
      }
      if (o.explore) {
        const r = await exploreNiches(ctx, o.explore, { maxSearches: num(o['max-searches']) ?? 20 });
        console.log(`Niches around "${r.seed}", proposed by ${r.model}, measured with ${r.searches} YouTube searches (data/niches.json):\n`);
        for (const c of r.candidates) {
          console.log(`${c.name}  gap ${c.gap}  (${c.mode})`);
          console.log(`   ${c.description}`);
          console.log(`   demand: ${c.demand.toLocaleString()} views a year across its top videos; ${c.strongStoryVideos} strong story video(s) in the last ${cfg.niche.recentMonths} months`);
          for (const e of c.examples) console.log(`   + ${e.views.toLocaleString()} views ${e.year}: ${e.title}`);
          for (const e of c.rivals) console.log(`   - already told, ${e.views.toLocaleString()} views: ${e.title}`);
        }
        return console.log('\nThe names and searches are the model\'s guesses; the numbers are YouTube\'s. Add the ones you want: wbp niches --adopt "<name>"');
      }
      const rows = nicheReport(cfg, store);
      if (!rows.length) return console.log('No niches yet. Explore some: wbp niches --explore "vallenato"');
      for (const r of rows) {
        console.log(`${r.name}${r.configured ? '' : r.name === 'default' ? '  (found before the channel had niches)' : '  (no longer in channel.json)'}`);
        console.log(`   ${r.ideas} ideas: ${r.waiting} waiting, ${r.inProgress} in progress, ${r.uploaded} uploaded, ${r.rejected} rejected; median score ${r.medianScore ?? '-'}${r.untold ? `; ${r.untold} with no story video yet` : ''}`);
      }
      return;
    }
    case 'research':
      return table(await P.research(ctx, o.query, { niche: o.niche }));
    case 'ideas':
      for (const j of store.inStage('idea').filter((x) => !o.niche || (x.research?.niche ?? 'default') === o.niche).sort((a, b) => b.research.score - a.research.score)) {
        const r = j.research;
        const rivals = r.mode === 'untold' ? `${r.recentStrong} story video(s) already` : `${r.recentStrong} strong recent`;
        console.log(`${j.id}  score ${r.score}  ${j.source.views.toLocaleString()} views ${j.source.publishedAt.slice(0, 4)}  ${rivals}  "${j.source.title}"${r.niche && r.niche !== 'default' ? `  [${r.niche}]` : ''}`);
        if (r.documented) console.log(`      documented: ${r.documented.title} (${r.documented.source}) ${r.documented.url}`);
        for (const c of r.competitors ?? []) console.log(`      ${c.views.toLocaleString()} views: ${c.title}`);
      }
      return;
    case 'brief':
      return table(await P.brief(ctx, { ids: args, top: num(o.top) ?? 1, again: o.again }));
    case 'source': {
      const id = need(args[0], 'job id', 'wbp source <id>');
      const job = store.get(id);
      if (!job) throw new Error(`No job ${id}`);
      if (o.remove) {
        removeSource(cfg, id, o.remove);
        return console.log(`${id}: removed ${o.remove}`);
      }
      if (o.wikipedia !== undefined) {
        const r = await P.wikipediaSource(ctx, job, { title: o.wikipedia || undefined, niche: job.research?.niche });
        if (!r) return console.log(`${id}: no Wikipedia article clearly about "${job.source?.title}". If there is one, name it: wbp source ${id} --wikipedia "<exact title>"`);
        return console.log(`${id}: ${r.source.id} ${r.source.label} (${r.source.text.length.toLocaleString()} characters) ${r.source.url}`);
      }
      if (o.file || o.label) {
        const text = o.file ? fs.readFileSync(o.file, 'utf8') : process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
        const src = addSource(cfg, id, { label: o.label ?? path.basename(o.file), url: o.url, text, now: ctx.now() });
        console.log(`${id}: ${src.id} ${src.label} (${src.text.length.toLocaleString()} characters)`);
        if (job.stage === 'briefed') console.log(`The brief was written before this source; write it again from the sources: wbp brief ${id} --again`);
        return;
      }
      const list = listSources(cfg, id);
      if (!list.length) return console.log(`${id} has no sources; its brief would come from the model's memory. Add one: wbp source ${id} --file passage.txt --label "…"`);
      for (const s of list) console.log(`${s.id}  ${s.kind.padEnd(9)}  ${s.text.length.toLocaleString().padStart(7)} chars  ${s.label}${s.url ? `  ${s.url}` : ''}`);
      return;
    }
    case 'draft':
      return table(await P.draft(ctx, { ids: args, top: num(o.top) ?? 1 }));
    case 'review':
      for (const j of store.inStage('briefed')) console.log(`${j.id}  brief     ${j.briefMeta.facts} facts to check  ${path.join('output', j.id, 'brief.md')}  then: wbp draft ${j.id}`);
      for (const j of store.inStage('scripted')) console.log(`${j.id}  ${j.script.beats ? 'story ' : 'script'}    ${j.scriptMeta.words} words  ${path.join('output', j.id, 'script.md')}  "${j.script.title}"`);
      return;
    case 'approve':
      return table([P.approve(ctx, need(args[0], 'job id', 'wbp approve <id>'), { force: o.force })]);
    case 'proofread': {
      const id = need(args[0], 'job id', 'wbp proofread <id> [--apply]');
      for (const l of describeReport(await proofread(ctx, id, { apply: o.apply }), id)) console.log(`  ${l}`);
      return;
    }
    case 'check': {
      const id = need(args[0], 'job id', 'wbp check <id> [--no-vision]');
      store.get(id);
      const r = await runCheck(cfg, id, { vision: !o['no-vision'] });
      if (r && !r.passed) process.exitCode = 1;
      return;
    }
    case 'produce': {
      const id = need(args[0], 'job id', 'wbp produce <id> [--rounds N]');
      const job = store.get(id);
      if (job.stage !== 'approved') throw new Error(`${id} is ${job.stage}; the director works on approved scripts`);
      const r = await produce({ cfg, id, rounds: num(o.rounds) ?? 3, ...directorSteps(cfg, id, { voice: store.get(id).voice ?? null }) });
      if (!r.passed) process.exitCode = 1;
      return;
    }
    case 'topic':
      return table([await P.topic(ctx, args.join(' '))]);
    case 'from-audio': {
      const file = need(args[0], 'recording', 'wbp from-audio <file> [--title "…"] [--lang en]');
      return table([await fromAudio(ctx, path.resolve(file), { title: o.title ?? '', lang: o.lang ?? '' })]);
    }
    case 'reject':
      return table([P.reject(ctx, need(args[0], 'job id', 'wbp reject <id>'), args.slice(1).join(' '))]);
    case 'music': {
      if (args[0] === 'licence' || args[0] === 'license') {
        const t = setTrackRights(cfg, need(args[1], 'file', 'wbp music licence <file> --licence "…" --source "…"'), { licence: o.licence ?? o.license, source: o.source, credit: o.credit });
        return console.log(`${t.file}: ${t.licence} (${t.source})`);
      }
      if (args[0] === 'add') {
        const t = addTrack(cfg, need(args[1], 'file', 'wbp music add <file> --licence "…" --source "…"'), {
          title: o.title, role: o.role ?? 'bed', moods: o.mood ?? [], licence: o.licence ?? o.license, source: o.source, credit: o.credit,
        });
        return console.log(`added ${t.file} (${t.role}, ${t.licence})`);
      }
      const { file, tracks } = loadLibrary(cfg);
      if (!tracks.length) return console.log(`${path.relative(process.cwd(), file)} has no tracks yet. Add one: wbp music add <file> --licence "own recording" --source "…"`);
      for (const t of tracks) {
        const problems = trackProblems(cfg, t);
        console.log(`${problems.length ? '!' : ' '} ${t.file}  ${t.role}${t.moods.length ? ` · ${t.moods.join(', ')}` : ''}  "${t.title}"  ${t.licence || '(no licence)'}${problems.length ? `   ${problems.join(', ')}` : ''}`);
      }
      return;
    }
    case 'sound': {
      const id = need(args[0], 'job id', 'wbp sound <id> [--again]');
      let sheet = readSound(cfg, id);
      if (!sheet || o.again) sheet = await planSound(ctx, id, { again: o.again });
      else console.log(`output/${id}/sound.json (plan it again with --again):`);
      for (const l of describeSheet(sheet)) console.log(`  ${l}`);
      for (const p of soundProblems(cfg, id, sheet)) console.log(`  ! ${p}`);
      return console.log('Edit the cue sheet by ear in wbp ui, or in the file; then render.');
    }
    case 'rights': {
      const id = need(args[0], 'job id', 'wbp rights <id> <file> --licence "…" --source "…"');
      store.get(id);
      const file = need(args[1], 'file', 'a file under output/<id>/local, e.g. music.m4a');
      if (!hasLicence(o.licence ?? o.license)) throw new Error('--licence is needed, e.g. --licence "own recording"');
      setRights(cfg, id, file, { licence: o.licence ?? o.license, source: o.source ?? '', credit: o.credit });
      for (const s of rightsOf(cfg, id)) console.log(`  ${hasLicence(s.licence) ? ' ' : '!'} ${s.file}  ${s.use}  ${s.licence || '(no licence)'}`);
      return;
    }
    case 'render': {
      const approved = store.inStage('approved');
      if (!approved.length) return console.log('No approved scripts to render.');
      console.log('Render each approved script on this machine (or with the Render button in "wbp ui"), watch it, then attach it:');
      const renderPy = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'local', 'render.py');
      const library = cfg.sound.library !== 'music/library.json' ? ['--library', JSON.stringify(cfg.paths.library)] : [];
      const opts = [...(cfg.render.voice ? ['--voice', cfg.render.voice] : []), ...library, ...(cfg.render.extraArgs ?? [])].join(' ');
      for (const j of approved) console.log(`  caffeinate -i ${cfg.render.python} ${renderPy} output/${j.id}${opts ? ` ${opts}` : ''}   # ${j.script.title}`);
      return console.log('  wbp attach <id>');
    }
    case 'attach': {
      const id = need(args[0], 'job id', 'wbp attach <id> [video.mp4]');
      return table([P.attach(ctx, id, args[1] ?? path.join(cfg.paths.output, id, 'local', 'video.mp4'))]);
    }
    case 'unattach':
      return table([P.unattach(ctx, need(args[0], 'job id', 'wbp unattach <id>'))]);
    case 'auth-youtube': {
      const file = await authorize({
        clientId: need(cfg.env.youtubeClientId, 'YOUTUBE_CLIENT_ID', 'Create a Desktop OAuth client in Google Cloud.'),
        clientSecret: need(cfg.env.youtubeClientSecret, 'YOUTUBE_CLIENT_SECRET', 'Create a Desktop OAuth client in Google Cloud.'),
        dataDir: cfg.paths.data,
      });
      return console.log(`Signed in; refresh token saved to ${path.relative(process.cwd(), file)}`);
    }
    case 'upload': {
      const release = store.lock();
      try {
        return table(await P.upload(ctx, { limit: num(o.limit) }));
      } finally {
        release();
      }
    }
    case 'run': {
      const release = store.lock();
      try {
        if (o.brief) await P.brief(ctx, { top: num(o.brief) });
        if (o.draft) await P.draft(ctx, { top: num(o.draft) });
        const waitingRender = store.inStage('approved').length;
        if (waitingRender) console.log(`${waitingRender} approved script(s) to render locally: wbp render`);
        await P.upload(ctx);
        const waiting = store.inStage('scripted').length + store.inStage('briefed').length;
        if (waiting) console.log(`${waiting} brief(s) or script(s) waiting for review: wbp review`);
        return;
      } finally {
        release();
      }
    }
    case 'ui': {
      // One App for every channel (src/ui/hub.js); --only serves just this
      // folder's channel, as before.
      let url;
      if (o.only) {
        const { startServer } = await import('./ui/server.js');
        const { port } = await startServer({ cfg, port: num(o.port) });
        url = `http://127.0.0.1:${port}/`;
        console.log(`wbp ui for ${path.basename(cfg.paths.root)}: ${url}  (Ctrl+C to stop)`);
      } else {
        const { startHub, hubHome } = await import('./ui/hub.js');
        const { port, hub } = await startHub({ port: num(o.port) ?? cfg.ui?.port ?? 4777, open: [cfg.paths.root] });
        url = hub.last ? `http://127.0.0.1:${port}/c/${hub.last}/` : `http://127.0.0.1:${port}/`;
        console.log(`wbp ui: ${hub.list.length} channel${hub.list.length === 1 ? '' : 's'} (${hub.list.map((c) => c.id).join(', ') || 'none yet'}) at http://127.0.0.1:${port}/  (Ctrl+C to stop)`);
        console.log(`  the list is kept in ${path.join(hubHome(), 'channels.json')}`);
      }
      if (!o['no-open'] && process.platform === 'darwin') (await import('node:child_process')).spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
      return new Promise(() => {});
    }
    case 'status':
      return table(store.all());
    case 'retry':
      return table([P.retry(ctx, need(args[0], 'job id', 'wbp retry <id>'))]);
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
