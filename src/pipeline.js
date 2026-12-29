// The stages, each safe to re-run. State moves only through Store, which is
// saved after every change.
import fs from 'node:fs';
import path from 'node:path';
import { findIdeas, subjectKey } from './research.js';
import { pickNiche, nicheList } from './niches.js';
import { listSources, addSource, MAX_CHARS, fitSources, sourceBudget } from './sources.js';
import { findArticle, getArticle } from './wikipedia.js';
import { writeScript, writeStory, estimateMinutes, askOllama } from './scriptwriter.js';
import { writeBrief, briefToMarkdown, briefFromMarkdown, briefProblems, numberFacts } from './brief.js';
import { toMarkdown, fromMarkdown, openingProblems } from './review.js';
import { webSearch, webFetch, searchKey } from './websearch.js';
import { modelStep } from './activity.js';
import { cleanMetadata, videoResource } from './youtube.js';
import { rightsProblems, musicCredits } from './music.js';
import { agentLanguage } from './config.js';

function jobDir(cfg, id) {
  const dir = path.join(cfg.paths.output, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---- research ----

export async function research(ctx, queries, { niche } = {}) {
  const { cfg, store, log } = ctx;
  // --query alone, with no niches set up, searches with the "niche" settings.
  const niches = queries?.length && !niche && !nicheList(cfg).length ? [{ ...cfg.niche, name: 'default' }] : pickNiche(cfg, niche);
  if (queries?.length && niches.length > 1) throw new Error(`--query searches one niche; say which with --niche (${niches.map((n) => n.name).join(', ')})`);
  const jobs = store.all();
  const known = new Set(jobs.map((j) => j.source?.id).filter(Boolean));
  // Every subject the channel has had, in any stage (rejected too: a person
  // said no to it once).
  const keys = jobs.flatMap((j) => (Array.isArray(j.research?.key) ? [j.research.key] : j.source?.title ? [subjectKey(j.source.title, 'untold'), subjectKey(j.source.title, 'revive')] : []));
  const yt = ctx.deps.research();
  const created = [];
  for (const n of niches) {
    if (niches.length > 1) log(`niche "${n.name}":`);
    const qs = queries?.length ? queries : n.queries;
    // YouTube is no model, but the Models panel shows the search too, so a
    // click on "Find topics" is seen doing something.
    const ideas = await modelStep({ agent: 'researcher', model: 'YouTube search', what: qs.join(', ').slice(0, 120) },
      () => findIdeas({ yt, cfg, niche: n, queries: qs, skipSourceIds: known, skipKeys: keys, log, now: ctx.now() }));
    for (const v of ideas) {
      keys.push(v.key);
      created.push(store.create({
        source: { id: v.id, title: v.title, channelTitle: v.channelTitle, views: v.views, seconds: v.seconds, publishedAt: v.publishedAt, query: v.query },
        research: {
          niche: n.name, key: v.key, score: v.score, viewsPerYear: v.viewsPerYear, recentStrong: v.recentStrong, recentTopViews: v.recentTopViews,
          ...(n.arc ? { arc: n.arc } : {}), ...(v.mode ? { mode: v.mode, competitors: v.competitors } : {}),
        },
      }));
    }
  }
  log(`${created.length} new ideas (${yt.searchCalls} searches, about ${yt.searchCalls * 100} of the 10,000 daily quota units)`);
  if (!created.length) {
    log('Find topics only looks on YouTube for old videos that did very well (see the channel\'s "niche" settings), to tell their story again. For a new subject, research it on the web instead: "Research a topic" (wbp topic "…").');
  }
  if (cfg.sources.wikipedia && created.length) {
    let found = 0;
    for (let i = 0; i < created.length; i++) {
      const job = created[i];
      try {
        const doc = await wikipediaSource(ctx, job, { niche: niches.find((n) => n.name === job.research.niche) });
        if (doc) {
          created[i] = doc.job;
          found++;
        }
      } catch (err) {
        log(`  Wikipedia: ${err.message}; the ideas are kept without it`);
        break;
      }
    }
    log(`Wikipedia (${cfg.sources.wikipedia}): an article for ${found} of ${created.length} new ideas`);
  }
  return created;
}

// Keep a Wikipedia article as one of the idea's sources: the one research
// finds for it, or the one a person names by its exact title.
export async function wikipediaSource(ctx, job, { title, niche } = {}) {
  const { cfg, store } = ctx;
  const lang = cfg.sources.wikipedia ?? cfg.niche.relevanceLanguage ?? 'en';
  const fetchImpl = ctx.deps.wikiFetch?.() ?? globalThis.fetch;
  // The niche says what world the idea is in ("vallenato"): a name is looked up.
  if (typeof niche === 'string' || niche === undefined) {
    const name = niche ?? job.research?.niche;
    niche = nicheList(cfg).find((n) => n.name === name) ?? cfg.niche;
  }
  const article = title
    ? await getArticle({ fetchImpl, lang, title })
    : await findArticle({ fetchImpl, lang, title: job.source?.title ?? '', mode: job.research?.mode, niche });
  if (!article) {
    if (title) throw new Error(`No article "${title}" on ${lang}.wikipedia.org`);
    return null;
  }
  const src = addSource(cfg, job.id, { label: `Wikipedia (${lang}): ${article.title}`, url: article.url, text: article.text, kind: 'wikipedia', now: ctx.now() });
  const updated = store.update(job.id, { research: { ...job.research, documented: { source: src.id, title: article.title, url: article.url, chars: article.text.length } } });
  return { job: updated, source: src };
}

// ---- scripts ----

// ---- fact briefs (script.format "story") ----

const briefFile = (cfg, id) => path.join(cfg.paths.output, id, 'brief.md');

export function readBrief(cfg, id) {
  const file = briefFile(cfg, id);
  if (!fs.existsSync(file)) throw new Error(`${id} has no brief.md; run: wbp brief ${id}`);
  return briefFromMarkdown(fs.readFileSync(file, 'utf8'));
}

const byScore = (a, b) => (b.research?.score ?? 0) - (a.research?.score ?? 0);

export async function brief(ctx, { ids, top = 1, again = false } = {}) {
  const { cfg, store, log } = ctx;
  const ideas = ids?.length ? ids.map((id) => store.get(id)) : store.inStage('idea').sort(byScore).slice(0, top);
  const done = [];
  for (const idea of ideas) {
    if (!idea) throw new Error(`No job ${ids[done.length]}`);
    // A brief can be written again, say after adding sources; the old one,
    // with your ticks, is kept as brief.prev.md.
    if (idea.stage === 'briefed' && !again) throw new Error(`${idea.id} has a brief already. Write it again (your ticks are kept in brief.prev.md): wbp brief ${idea.id} --again`);
    if (!['idea', 'briefed'].includes(idea.stage)) throw new Error(`${idea.id} is ${idea.stage}, not an idea`);
    const sources = listSources(cfg, idea.id);
    log(`Writing the fact brief for ${idea.id}: "${idea.idea?.subject ?? idea.source?.title}"${sources.length ? ` from ${sources.length} source(s) and the model's memory` : ' from the model\'s memory (no sources: wbp source)'}`);
    let res;
    try {
      res = await writeBrief({ idea, cfg, sources, fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch });
    } catch (err) {
      if (idea.stage === 'idea') store.fail(idea.id, 'brief', err);
      log(`  failed: ${err.message}`);
      continue;
    }
    const file = briefFile(cfg, idea.id);
    jobDir(cfg, idea.id);
    if (fs.existsSync(file)) fs.copyFileSync(file, file.replace(/\.md$/, '.prev.md'));
    fs.writeFileSync(file, briefToMarkdown(idea, res.brief, sources));
    const fromSources = res.brief.facts.filter((f) => f.source && f.source !== 'memory').length;
    const job = store.update(idea.id, { stage: 'briefed', briefMeta: { facts: res.brief.facts.length, fromSources, model: res.model, usage: res.usage } });
    log(`  ${res.brief.facts.length} facts to check${sources.length ? `, ${fromSources} from your sources` : ''} -> ${path.relative(cfg.paths.root, file)}`);
    if (res.cut.length) log(`  ${res.cut.join(', ')} shortened to fit the model's context (script.ollamaNumCtx = ${cfg.script.ollamaNumCtx}); paste only the part about this story`);
    done.push(job);
  }
  return done;
}

// ---- scripts ----

export async function draft(ctx, { ids, top = 1 } = {}) {
  const { cfg, store, log } = ctx;
  const story = cfg.script.format === 'story';
  if (!story && cfg.script.format !== 'explainer') throw new Error(`script.format must be "story" or "explainer", not "${cfg.script.format}"`);
  const from = story ? 'briefed' : 'idea';
  let ideas;
  if (ids?.length) ideas = ids.map((id) => store.get(id));
  else {
    // Only briefs a person has finished checking are ready for a story.
    ideas = store.inStage(from).sort(byScore);
    if (story) {
      ideas = ideas.filter((j) => {
        try {
          return !briefProblems(readBrief(cfg, j.id), cfg.story).length;
        } catch {
          return false;
        }
      });
      if (!ideas.length) log('No checked briefs yet: tick every fact in output/<id>/brief.md first');
    }
    ideas = ideas.slice(0, top);
  }
  const done = [];
  for (const idea of ideas) {
    if (idea.stage !== from) {
      throw new Error(story && idea.stage === 'idea' ? `${idea.id} has no checked facts yet; run: wbp brief ${idea.id}` : `${idea.id} is ${idea.stage}, not ${story ? 'briefed' : 'an idea'}`);
    }
    let checked;
    if (story) {
      const file = briefFile(cfg, idea.id);
      const md = fs.readFileSync(file, 'utf8');
      checked = briefFromMarkdown(md);
      const problems = briefProblems(checked, cfg.story);
      if (problems.length) throw new Error(`${path.relative(cfg.paths.root, file)}: ${problems.join('; ')}`);
      fs.writeFileSync(file, numberFacts(md)); // fact ids stay fixed from here on
    }
    const avoidTitles = store.all().map((j) => j.script?.title).filter(Boolean);
    log(`Writing a ${story ? 'story' : 'script'} for ${idea.id}: ${story ? `"${checked.subject}", from ${checked.facts.length} checked facts` : `inspired by "${idea.source.title}"`}`);
    let res;
    try {
      const args = { idea, cfg, avoidTitles, fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch, log };
      res = story ? await writeStory({ ...args, brief: checked }) : await writeScript(args);
    } catch (err) {
      store.fail(idea.id, 'script', err);
      log(`  failed: ${err.message}`);
      continue;
    }
    let job = store.update(
      idea.id,
      { stage: 'scripted', script: res.script, scriptMeta: { words: res.words, model: res.model, usage: res.usage, ...(res.arc ? { arc: res.arc } : {}) } },
    );
    const file = path.join(jobDir(cfg, job.id), 'script.md');
    fs.writeFileSync(file, toMarkdown(job));
    log(`  ${res.words} words${res.script.beats ? ` in ${res.script.beats.length} beats` : ''} by ${res.model} -> ${path.relative(cfg.paths.root, file)}`);
    if (!cfg.review.required) {
      job = store.update(job.id, { stage: 'approved', approvedBy: 'auto' }, 'review.required is false');
      log('  approved without review (review.required is false)');
    }
    done.push(job);
  }
  return done;
}

// A story's beats may only name facts that are ticked in its brief.
export function beatFactProblems(cfg, id, beats) {
  if (!beats?.length || !fs.existsSync(briefFile(cfg, id))) return [];
  const ticked = new Set(readBrief(cfg, id).facts.filter((f) => f.done).map((f) => f.id));
  const out = [];
  beats.forEach((b, i) => {
    const bad = b.facts.filter((f) => !ticked.has(f));
    if (bad.length) out.push(`beat ${i + 1} (${b.kind}) uses ${bad.join(', ')}, which brief.md does not have ticked`);
  });
  return out;
}

export function approve(ctx, id, { force = false } = {}) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'scripted') throw new Error(`${id} is ${job.stage}; only scripted jobs can be approved`);
  const file = path.join(cfg.paths.output, id, 'script.md');
  const parsed = fromMarkdown(fs.readFileSync(file, 'utf8'));
  if (parsed.unchecked.length && !force) {
    throw new Error(
      `${parsed.unchecked.length} claim(s) in ${path.relative(cfg.paths.root, file)} are not ticked:\n${parsed.unchecked.map((c) => `  - ${c}`).join('\n')}\nCheck them and mark "- [x]", or pass --force.`,
    );
  }
  if (!parsed.script) throw new Error(`The "## Script" section of ${path.relative(cfg.paths.root, file)} is empty`);
  const opening = openingProblems(parsed.opening);
  if (opening.length) throw new Error(`${path.relative(cfg.paths.root, file)}: ${opening.join('; ')}.`);
  const facts = beatFactProblems(cfg, id, parsed.beats);
  if (facts.length) throw new Error(`${path.relative(cfg.paths.root, file)}: ${facts.join('; ')}. Tick the fact in brief.md, or take it out of the beat.`);
  const minutes = estimateMinutes(parsed.script, cfg.script.wordsPerMinute);
  const { unchecked, ...script } = parsed;
  const updated = store.update(id, { stage: 'approved', script, approvedBy: 'person', approvedAt: new Date(ctx.now()).toISOString() });
  ctx.log(`${id}: about ${minutes.toFixed(1)} min of narration. Render it on this machine: python local/render.py output/${id}`);
  return updated;
}

// An approved script, changed before its video is made. The same checks as
// approve; render.py redoes only the scenes whose words changed.
export function editApproved(ctx, id, markdown) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'approved') throw new Error(`${id} is ${job.stage}; only an approved script is changed this way`);
  const parsed = fromMarkdown(markdown);
  if (parsed.unchecked.length) throw new Error(`${parsed.unchecked.length} claim(s) are not ticked. Check each one ("- [x]") or delete it with its sentence.`);
  if (!parsed.script) throw new Error('The "## Script" section is empty');
  const opening = openingProblems(parsed.opening);
  if (opening.length) throw new Error(opening.join('; '));
  const facts = beatFactProblems(cfg, id, parsed.beats);
  if (facts.length) throw new Error(`${facts.join('; ')}. Tick the fact in brief.md, or take it out of the beat.`);
  fs.writeFileSync(path.join(cfg.paths.output, id, 'script.md'), markdown);
  staleRender(cfg, id);
  const { unchecked, ...script } = parsed;
  return store.update(id, { script, editedAt: new Date(ctx.now()).toISOString() }, 'script edited after approval; render it again');
}

// After a change to an approved job (its words, a scene's prompt, a
// pronunciation), the video made before it is stale: it goes, with its
// subtitles and its check, so "Use this video" cannot attach it. Scenes,
// voices and drawings stay; the next render redoes only what changed.
export function staleRender(cfg, id) {
  const local = path.join(cfg.paths.output, id, 'local');
  for (const f of ['video.mp4', 'video.srt', 'video.subs.mp4', 'review.json']) fs.rmSync(path.join(local, f), { force: true });
}

export function reject(ctx, id, reason = '') {
  const job = ctx.store.get(id);
  if (!['idea', 'briefed', 'scripted'].includes(job.stage)) throw new Error(`${id} is ${job.stage}; only ideas, briefs and scripts can be rejected`);
  return ctx.store.update(id, { stage: 'rejected', rejectReason: reason }, reason || 'rejected');
}

// ---- render ----

// local/render.py draws, voices and animates an approved script on this
// machine and writes output/<id>/local/video.mp4. Once a person has watched
// it, attach makes it the video that gets uploaded.
export function attach(ctx, id, videoFile) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'approved') throw new Error(`${id} is ${job.stage}; attach a video to an approved script`);
  if (!fs.existsSync(videoFile)) throw new Error(`No file ${videoFile}`);
  if (job.editedAt && fs.statSync(videoFile).mtimeMs < Date.parse(job.editedAt)) {
    throw new Error(`${videoFile} was made before the script was edited (${job.editedAt}); render it again first`);
  }
  const dest = path.join(jobDir(cfg, id), 'video.mp4');
  fs.copyFileSync(videoFile, dest);
  // Subtitles render.py wrote next to the video travel with it, for upload.
  const srt = videoFile.replace(/\.[^./]+$/, '.srt');
  const srtDest = path.join(jobDir(cfg, id), 'video.srt');
  if (srt !== videoFile && fs.existsSync(srt)) fs.copyFileSync(srt, srtDest);
  else fs.rmSync(srtDest, { force: true });
  const bytes = fs.statSync(dest).size;
  return store.update(id, { stage: 'rendered', video: { file: path.relative(cfg.paths.root, dest), bytes, source: path.resolve(videoFile) } }, 'video attached');
}

// Back from "rendered" to "approved": to change the music, a picture or the
// opening after watching, or after upload held the video back. The render's
// files under local/ stay, so a new render only redoes what changed.
export function unattach(ctx, id) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'rendered') throw new Error(`${id} is ${job.stage}; only a rendered video waiting for upload can go back`);
  if (job.youtube?.sessionUrl) throw new Error(`${id} has an upload in progress; run wbp upload to finish it first`);
  fs.rmSync(path.join(jobDir(cfg, id), 'video.mp4'), { force: true });
  fs.rmSync(path.join(jobDir(cfg, id), 'video.srt'), { force: true });
  return store.update(id, { stage: 'approved', video: null }, 'video set aside to change it');
}

// ---- upload ----

export function nextSlots(cfg, store, count, now) {
  const taken = new Set(store.all().map((j) => j.youtube?.publishAt).filter(Boolean));
  const { timesUtc, minDaysFromNow } = cfg.youtube.schedule;
  const slots = [];
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() + minDaysFromNow);
  for (let d = 0; slots.length < count && d < 3650; d++) {
    for (const t of [...timesUtc].sort()) {
      const [h, m] = t.split(':').map(Number);
      const at = new Date(day.getTime() + d * 86_400_000);
      at.setUTCHours(h, m, 0, 0);
      const iso = at.toISOString();
      if (at.getTime() > now && !taken.has(iso) && slots.length < count) slots.push(iso);
    }
  }
  return slots;
}

export async function upload(ctx, { limit, ids } = {}) {
  const { cfg, store, log } = ctx;
  const ready = store.inStage('rendered').filter((j) => !ids?.length || ids.includes(j.id));
  if (ids?.length && ready.length < ids.length) throw new Error(`Only rendered videos can be uploaded; not rendered: ${ids.filter((id) => !ready.some((j) => j.id === id)).join(', ')}`);
  // A sound without a licence is the likeliest Content ID claim: hold the
  // video back until every sound in its mix has one.
  const blocked = new Map(ready.map((j) => [j.id, rightsProblems(cfg, j.id)]).filter(([, p]) => p.length));
  for (const [id, problems] of blocked) log(`${id}: not uploaded, ${problems.join('; ')}. Give it a licence (wbp music licence <file> …, wbp rights <id> <file> …, or the job page in wbp ui), or take it out: wbp unattach ${id}, change the music, render again.`);
  const jobs = ready.filter((j) => !blocked.has(j.id)).slice(0, limit ?? cfg.youtube.maxUploadsPerRun);
  if (!jobs.length) return [];
  const uploader = await ctx.deps.uploader();
  const uploaded = [];
  for (let job of jobs) {
    let publishAt = job.youtube?.publishAt ?? null;
    if (!publishAt && cfg.youtube.schedule.enabled) [publishAt] = nextSlots(cfg, store, 1, ctx.now());
    const s = job.script;
    const meta = cleanMetadata({
      title: s.title,
      description: [s.description, musicCredits(cfg, job.id).join('\n'), cfg.youtube.disclosureLine].filter(Boolean).join('\n\n'),
      tags: [...s.tags, ...cfg.youtube.defaultTags],
    });
    const resource = videoResource(meta, cfg, publishAt);
    try {
      const result = await uploader.upload({
        file: path.join(cfg.paths.root, job.video.file),
        resource,
        notifySubscribers: cfg.youtube.notifySubscribers,
        sessionUrl: job.youtube?.sessionUrl,
        onSession: (sessionUrl) => {
          job = store.update(job.id, { youtube: { ...job.youtube, sessionUrl, publishAt } });
        },
      });
      job = store.update(job.id, {
        stage: 'uploaded',
        youtube: { ...job.youtube, videoId: result.id, url: `https://youtu.be/${result.id}`, publishAt, privacy: resource.status.privacyStatus, uploadedAt: new Date(ctx.now()).toISOString() },
      });
      log(`${job.id}: uploaded ${job.youtube.url} (${publishAt ? `publishes ${publishAt}` : resource.status.privacyStatus})`);
      for (const name of ['thumbnail.jpg', 'thumbnail.png']) {
        const thumb = path.join(cfg.paths.output, job.id, name);
        if (!fs.existsSync(thumb)) continue;
        try {
          await uploader.setThumbnail(result.id, thumb);
          log(`  thumbnail set from ${name}`);
        } catch (err) {
          log(`  ${err.message}`);
        }
        break;
      }
      // The subtitles go up after the video; a failure here never undoes the upload.
      const srt = path.join(cfg.paths.output, job.id, 'video.srt');
      if (fs.existsSync(srt)) {
        const language = agentLanguage(cfg);
        if (uploader.captions === false) {
          log(`  subtitles not sent: the YouTube sign-in does not allow captions. Run "wbp auth-youtube" again, or add ${path.relative(cfg.paths.root, srt)} in YouTube Studio.`);
        } else {
          try {
            await uploader.setCaptions(result.id, srt, { language });
            job = store.update(job.id, { youtube: { ...job.youtube, captions: language } });
            log(`  subtitles added (${language})`);
          } catch (err) {
            log(`  ${err.message}. Add ${path.relative(cfg.paths.root, srt)} in YouTube Studio instead.`);
          }
        }
      }
      uploaded.push(job);
    } catch (err) {
      store.fail(job.id, 'upload', err);
      log(`${job.id}: ${err.message}`);
    }
  }
  return uploaded;
}

// ---- recovery ----

export function retry(ctx, id) {
  const { store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'failed') throw new Error(`${id} is ${job.stage}, not failed`);
  const hasBrief = fs.existsSync(briefFile(ctx.cfg, id));
  const back = { brief: 'idea', script: hasBrief ? 'briefed' : 'idea', render: 'approved', upload: 'rendered' }[job.failedStage];
  if (!back) throw new Error(`Don't know how to retry stage ${job.failedStage}`);
  return store.update(id, { stage: back, lastError: null }, 'retry');
}

// ---- a topic you name, researched on the web ----

// A new idea for a subject a person names (a product launched this month,
// say): the web search finds pages about it and the best few are kept as the
// idea's sources (output/<id>/sources/S1.md...). The script or the brief is
// then written from them, and every claim still waits to be ticked.
export async function topic(ctx, query, { pages = 4, researcher = true, voice = null } = {}) {
  const { cfg, store, log } = ctx;
  const subject = String(query ?? '').replace(/\s+/g, ' ').trim();
  if (!subject) throw new Error('Say what the video is about');
  const key = searchKey(cfg);
  const fetchImpl = ctx.deps.web?.() ?? globalThis.fetch;
  const lang = cfg.youtube?.defaultLanguage;
  // Official documentation is the source of truth: the researcher names the
  // sites that speak for the subject, and those are searched first.
  const sites = researcher ? await officialSites(ctx, subject) : [];
  let results = [];
  if (sites.length) {
    log(`Searching the official sites (${sites.join(', ')}) for "${subject}"...`);
    results = await webSearch({ query: `${subject} ${siteFilter(sites)}`, max: Math.min(10, pages * 2), key, lang, fetchImpl }).catch((err) => {
      log(`  ${err.message}`);
      return [];
    });
  }
  if (results.filter((r) => isOfficial(r.url, sites)).length < pages) {
    log(`Searching the web for "${subject}"...`);
    results = [...results, ...await webSearch({ query: subject, max: Math.min(10, pages * 2), key, lang, fetchImpl })];
  }
  results = results.filter((r) => r.url);
  if (!results.length) throw new Error(`The web search found nothing for "${subject}"; try other words`);
  const job = store.create({ source: { kind: 'web', title: subject, query: subject }, research: { score: 0, mode: 'topic', key: subject.toLowerCase(), official: sites }, ...(voice ? { voice } : {}) });
  const kept = await keepPages(ctx, job.id, results, pages, fetchImpl, sites);
  if (!kept) {
    store.update(job.id, { stage: 'rejected', rejectReason: 'no page could be read' }, 'no page could be read');
    throw new Error(`None of the pages found for "${subject}" could be read`);
  }
  // The researcher then looks for what those pages leave out.
  if (researcher) {
    try {
      await fillGaps(ctx, job.id);
    } catch (err) {
      log(`The researcher could not look for what is missing (${err.message}); the idea keeps the pages it has`);
    }
  }
  const all = listSources(cfg, job.id);
  log(`${job.id}: a new idea with ${all.length} source(s) from the web, ${all.filter((x) => x.kind === 'official').length} of them official. Write its ${cfg.script.format === 'story' ? 'brief' : 'script'} next; it will use them.`);
  return store.get(job.id);
}

// "site:a OR site:b" for a search.
const siteFilter = (sites) => `(${sites.map((x) => `site:${x}`).join(' OR ')})`;

export function isOfficial(url, sites = []) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return sites.some((x) => host === x || host.endsWith(`.${x}`));
}

// The web sites that speak for a subject (its maker's documentation, the
// standard's body, the project's own site), as the researcher names them.
export async function officialSites(ctx, subject) {
  const { cfg, log } = ctx;
  try {
    const reply = await askOllama({
      fetchImpl: ctx.deps?.fetch?.() ?? globalThis.fetch, s: cfg.script,
      prompt: `Subject of a video: ${subject}\n\nWhich web sites are the official sources for it: the documentation and announcements of the company, project or body that makes or owns what the subject is about (e.g. docs.aws.amazon.com and aws.amazon.com for an AWS service; python.org for Python). Give their domains only, at most 4, most authoritative first. No blogs, news, Medium or comparison sites. If the subject has no clear owner, give none.`,
      system: 'You are the researcher of a video studio. Answer in JSON.',
      schema: { type: 'object', properties: { sites: { type: 'array', maxItems: 4, items: { type: 'string' } } }, required: ['sites'] },
      temperature: 0.1, agent: 'researcher', what: 'the official sites',
    });
    const sites = [...new Set((JSON.parse(reply.text).sites ?? [])
      .map((x) => String(x).toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, ''))
      .filter((x) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x)))].slice(0, 4);
    log(sites.length ? `Official sites: ${sites.join(', ')}` : 'The researcher found no official site for this subject');
    return sites;
  } catch (err) {
    log(`The researcher could not name the official sites (${err.message}); searching the whole web`);
    return [];
  }
}

// Reads the pages found and keeps up to `pages` of them as the job's sources
// (a page that cannot be read keeps what the search showed). Returns how many.
async function keepPages(ctx, id, results, pages, fetchImpl, sites = ctx.store.get(id).research?.official ?? []) {
  const { cfg, log } = ctx;
  // Official pages first, each address once.
  const seen = new Set();
  results = [...results.filter((r) => isOfficial(r.url, sites)), ...results.filter((r) => !isOfficial(r.url, sites))]
    .filter((r) => !seen.has(r.url) && seen.add(r.url));
  const known = new Set(listSources(cfg, id).map((x) => x.url).filter(Boolean));
  let kept = 0;
  for (const r of results) {
    if (known.has(r.url)) continue;
    if (kept >= pages) break;
    let { title, content: text } = r;
    try {
      const page = await webFetch({ url: r.url, fetchImpl });
      if ((page.content ?? '').length > text.length) {
        text = page.content;
        title = page.title || title;
      }
    } catch (err) {
      log(`  could not read ${r.url} (${err.message}); keeping what the search showed`);
    }
    try {
      const s = addSource(cfg, id, { label: title || r.url, url: r.url, text: text.slice(0, MAX_CHARS), kind: isOfficial(r.url, sites) ? 'official' : 'web' });
      kept++;
      log(`  ${s.id}${s.kind === 'official' ? ' (official)' : ''}: ${s.label} (${r.url})`);
    } catch (err) {
      log(`  left out ${r.url}: ${err.message}`);
    }
  }
  return kept;
}

// More pages for an idea, with search words a person chooses.
export async function webSources(ctx, id, query, { pages = 3, official = false } = {}) {
  const { cfg, store, log } = ctx;
  const job = store.get(id);
  const words = String(query ?? '').replace(/\s+/g, ' ').trim() || job.source?.title;
  if (!words) throw new Error('Say what to search for');
  const fetchImpl = ctx.deps.web?.() ?? globalThis.fetch;
  const sites = job.research?.official ?? [];
  const q = official && sites.length ? `${words} ${siteFilter(sites)}` : words;
  log(`Searching ${official && sites.length ? 'the official sites' : 'the web'} for "${words}"...`);
  const results = (await webSearch({ query: q, max: 10, key: searchKey(cfg), lang: cfg.youtube?.defaultLanguage, fetchImpl })).filter((r) => r.url);
  let kept = await keepPages(ctx, id, results, pages, fetchImpl);
  if (!kept && q !== words) {
    log('  nothing new on the official sites; searching the whole web');
    kept = await keepPages(ctx, id, (await webSearch({ query: words, max: 10, key: searchKey(cfg), lang: cfg.youtube?.defaultLanguage, fetchImpl })).filter((r) => r.url), pages, fetchImpl);
  }
  if (!kept) throw new Error(`No new page found for "${words}"; try other words`);
  log(`${id}: ${kept} more source(s) from the web.${job.stage === 'briefed' ? ' Write the brief again to use them.' : ''}`);
  return kept;
}

// ---- the researcher: what the sources still miss ----

const GAPS_SCHEMA = {
  type: 'object',
  properties: {
    missing: { type: 'string', description: 'In one or two sentences, what a good video on this subject needs that the sources do not cover' },
    searches: {
      type: 'array', maxItems: 3,
      items: { type: 'object', properties: { query: { type: 'string' }, why: { type: 'string' }, official: { type: 'boolean', description: 'true when the official sites should have the answer' } }, required: ['query', 'why', 'official'] },
    },
  },
  required: ['missing', 'searches'],
};

export function gapsPrompt({ job, sources, cfg }) {
  const subject = job.idea?.subject ?? job.script?.title ?? job.source?.title ?? '';
  return [
    `Subject of a ${cfg.script.targetMinutes}-minute ${cfg.script.format === 'story' ? 'story' : 'explainer'} video: ${subject}`,
    ...(job.idea?.angle ? [`Angle: ${job.idea.angle}`] : []),
    `Audience: ${cfg.script.audience}`,
    ...(job.research?.official?.length ? [`Its official sites (the source of truth): ${job.research.official.join(', ')}`] : []),
    sources.length
      ? `The sources it has so far:\n\n${sources.map((x) => `[${x.id}]${x.kind === 'official' ? ' (official)' : ''} ${x.label}${x.url ? ` (${x.url})` : ''}\n${x.text}`).join('\n\n---\n\n')}`
      : 'It has no sources yet.',
    'Say what the video still needs that these sources do not cover (a part of the subject the person asked about, a comparison, the alternatives, numbers, dates, who made it, a recent change), and write at most 3 web searches that would find it: short, specific, in the words a page about it would use. Do not search for what the sources already cover. Official documentation is the source of truth: look there first (official: true) for what the subject is and how it works; use other sites only for what the official ones would not say, such as comparisons with alternatives or opinions.',
  ].join('\n\n');
}

// The researcher reads the idea's sources, says what is missing and searches
// the web for it; the best new page of each search is kept as a source.
export async function fillGaps(ctx, id) {
  const { cfg, store, log } = ctx;
  let job = store.get(id);
  // An idea made before official sites were named gets them now, and the
  // pages it has from them are marked official.
  if (!Array.isArray(job.research?.official)) {
    const official = await officialSites(ctx, job.source?.title ?? job.idea?.subject ?? id);
    job = store.update(id, { research: { ...(job.research ?? {}), official } });
    const dir = path.join(cfg.paths.output, id, 'sources');
    for (const x of listSources(cfg, id)) {
      if (x.kind === 'web' && isOfficial(x.url, official)) {
        const f = path.join(dir, `${x.id}.md`);
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^Kind: web$/m, 'Kind: official'));
        log(`  ${x.id} is from an official site`);
      }
    }
  }
  const sources = fitSources(listSources(cfg, id), Math.min(60_000, sourceBudget(cfg.script)));
  const reply = await askOllama({
    fetchImpl: ctx.deps?.fetch?.() ?? globalThis.fetch, s: cfg.script, prompt: gapsPrompt({ job, sources, cfg }),
    system: 'You are the researcher of a video studio. You find what is missing from the sources of a video before it is written. Answer in JSON.',
    schema: GAPS_SCHEMA, temperature: 0.2, agent: 'researcher', what: 'what the sources miss',
  });
  let plan;
  try {
    plan = JSON.parse(reply.text);
  } catch {
    throw new Error(`${cfg.script.ollamaModel} did not answer with a list of searches; try again`);
  }
  log(`Missing: ${plan.missing}`);
  const searches = (plan.searches ?? []).map((x) => ({ ...x, query: String(x.query ?? '').trim() })).filter((x) => x.query).slice(0, 3);
  if (!searches.length) {
    log('The researcher found nothing missing.');
    return 0;
  }
  let kept = 0;
  for (const q of searches) {
    log(`- "${q.query}"${q.official ? ' on the official sites' : ''} (${q.why})`);
    try {
      kept += await webSources(ctx, id, q.query, { pages: 1, official: Boolean(q.official) });
    } catch (err) {
      log(`  ${err.message}`);
    }
  }
  log(`${id}: ${kept} new source(s) for what was missing (${searches.length} searches).${job.stage === 'briefed' ? ' Write the brief again to use them.' : job.stage === 'idea' ? '' : ' Write the script again to use them.'}`);
  return kept;
}
