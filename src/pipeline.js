// The stages, each safe to re-run. State moves only through Store, which is
// saved after every change.
import fs from 'node:fs';
import path from 'node:path';
import { findIdeas } from './research.js';
import { writeScript, estimateMinutes } from './scriptwriter.js';
import { toMarkdown, fromMarkdown, openingProblems } from './review.js';
import { cleanMetadata, videoResource } from './youtube.js';

function jobDir(cfg, id) {
  const dir = path.join(cfg.paths.output, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---- research ----

export async function research(ctx, queries) {
  const { cfg, store, log } = ctx;
  const q = queries?.length ? queries : cfg.niche.queries;
  if (!q.length) throw new Error('No search terms. Add niche.queries to wbp.config.json or pass --query.');
  const known = new Set(store.all().map((j) => j.source?.id).filter(Boolean));
  const yt = ctx.deps.research();
  const ideas = await findIdeas({ yt, cfg, queries: q, skipSourceIds: known, log, now: ctx.now() });
  const created = ideas.map((v) =>
    store.create({
      source: { id: v.id, title: v.title, channelTitle: v.channelTitle, views: v.views, seconds: v.seconds, publishedAt: v.publishedAt, query: v.query },
      research: { score: v.score, viewsPerYear: v.viewsPerYear, recentStrong: v.recentStrong, recentTopViews: v.recentTopViews, ...(v.mode ? { mode: v.mode, competitors: v.competitors } : {}) },
    }),
  );
  log(`${created.length} new ideas (${yt.searchCalls} of the 100 daily search.list calls used)`);
  return created;
}

// ---- scripts ----

export async function draft(ctx, { ids, top = 1 } = {}) {
  const { cfg, store, log } = ctx;
  const ideas = ids?.length
    ? ids.map((id) => store.get(id))
    : store.inStage('idea').sort((a, b) => (b.research?.score ?? 0) - (a.research?.score ?? 0)).slice(0, top);
  const done = [];
  for (const idea of ideas) {
    if (idea.stage !== 'idea') throw new Error(`${idea.id} is ${idea.stage}, not an idea`);
    const avoidTitles = store.all().map((j) => j.script?.title).filter(Boolean);
    log(`Writing a script for ${idea.id}: inspired by "${idea.source.title}"`);
    let res;
    try {
      res = await writeScript({
        idea,
        cfg,
        avoidTitles,
        fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch,
        log,
      });
    } catch (err) {
      store.fail(idea.id, 'script', err);
      log(`  failed: ${err.message}`);
      continue;
    }
    let job = store.update(
      idea.id,
      { stage: 'scripted', script: res.script, scriptMeta: { words: res.words, model: res.model, usage: res.usage } },
    );
    const file = path.join(jobDir(cfg, job.id), 'script.md');
    fs.writeFileSync(file, toMarkdown(job));
    log(`  ${res.words} words by ${res.model} -> ${path.relative(cfg.paths.root, file)}`);
    if (!cfg.review.required) {
      job = store.update(job.id, { stage: 'approved', approvedBy: 'auto' }, 'review.required is false');
      log('  approved without review (review.required is false)');
    }
    done.push(job);
  }
  return done;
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
  const minutes = estimateMinutes(parsed.script, cfg.script.wordsPerMinute);
  const { unchecked, ...script } = parsed;
  const updated = store.update(id, { stage: 'approved', script, approvedBy: 'person', approvedAt: new Date(ctx.now()).toISOString() });
  ctx.log(`${id}: about ${minutes.toFixed(1)} min of narration. Render it on this machine: python local/render.py output/${id}`);
  return updated;
}

export function reject(ctx, id, reason = '') {
  const job = ctx.store.get(id);
  if (!['idea', 'scripted'].includes(job.stage)) throw new Error(`${id} is ${job.stage}; only ideas and scripts can be rejected`);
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
  const dest = path.join(jobDir(cfg, id), 'video.mp4');
  fs.copyFileSync(videoFile, dest);
  const bytes = fs.statSync(dest).size;
  return store.update(id, { stage: 'rendered', video: { file: path.relative(cfg.paths.root, dest), bytes, source: path.resolve(videoFile) } }, 'video attached');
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
  const jobs = ready.slice(0, limit ?? cfg.youtube.maxUploadsPerRun);
  if (!jobs.length) return [];
  const uploader = await ctx.deps.uploader();
  const uploaded = [];
  for (let job of jobs) {
    let publishAt = job.youtube?.publishAt ?? null;
    if (!publishAt && cfg.youtube.schedule.enabled) [publishAt] = nextSlots(cfg, store, 1, ctx.now());
    const s = job.script;
    const meta = cleanMetadata({
      title: s.title,
      description: [s.description, cfg.youtube.disclosureLine].filter(Boolean).join('\n\n'),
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
  const back = { script: 'idea', render: 'approved', upload: 'rendered' }[job.failedStage];
  if (!back) throw new Error(`Don't know how to retry stage ${job.failedStage}`);
  return store.update(id, { stage: back, lastError: null }, 'retry');
}
